import type { BrowserWindow, MenuItem, MenuItemConstructorOptions } from 'electron'

import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { IPC_CHANNELS } from '@pact/contracts'
import { createNativeTranslator } from '@pact/i18n/native'

import { createRendererTrust, type TrustedIpcEvent } from '../renderer-trust.js'
import { ApplicationMenu } from './application-menu.js'

interface FakeMenu {
  items: FakeMenuItem[]
  getMenuItemById: (id: string) => FakeMenuItem | null
}

interface FakeMenuItem {
  id?: string
  label?: string
  role?: string
  type?: string
  enabled?: boolean
  visible?: boolean
  checked?: boolean
  accelerator?: string
  submenu?: FakeMenu
  click: NonNullable<MenuItemConstructorOptions['click']>
}

function findMenuItemById(items: FakeMenuItem[], id: string): FakeMenuItem | null {
  for (const item of items) {
    if (item.id === id) return item
    const nested = item.submenu ? findMenuItemById(item.submenu.items, id) : null
    if (nested) return nested
  }
  return null
}

function isFakeMenu(value: unknown): value is FakeMenu {
  return (
    typeof value === 'object' &&
    value !== null &&
    'items' in value &&
    Array.isArray(value.items) &&
    'getMenuItemById' in value
  )
}

function isFakeMenuItem(option: MenuItemConstructorOptions | FakeMenuItem): option is FakeMenuItem {
  return 'submenu' in option && isFakeMenu(option.submenu)
}

const harness = vi.hoisted(() => {
  let currentAppMenu: FakeMenu | null = null
  const setApplicationMenuCalls: Array<FakeMenu | null> = []
  const handlers = new Map<string, (event: TrustedIpcEvent, input?: unknown) => unknown>()
  const appListeners = new Map<string, Set<(...args: unknown[]) => void>>()
  let focusedWindow: BrowserWindow | null = null

  function toItem(option: MenuItemConstructorOptions | FakeMenuItem): FakeMenuItem {
    if (isFakeMenuItem(option)) return option
    const rawSubmenu = option.submenu
    const submenu = Array.isArray(rawSubmenu)
      ? buildMenu(rawSubmenu)
      : isFakeMenu(rawSubmenu)
        ? rawSubmenu
        : undefined
    return {
      ...(option.id ? { id: option.id } : {}),
      ...(option.label ? { label: option.label } : {}),
      ...(option.role ? { role: option.role } : {}),
      ...(option.type ? { type: option.type } : {}),
      enabled: option.enabled ?? true,
      visible: option.visible ?? true,
      checked: option.checked ?? false,
      ...(option.accelerator ? { accelerator: option.accelerator } : {}),
      ...(submenu ? { submenu } : {}),
      click: typeof option.click === 'function' ? option.click : () => undefined,
    }
  }

  function buildMenu(template: Array<MenuItemConstructorOptions | FakeMenuItem>): FakeMenu {
    const items = template.map(toItem)
    return {
      items,
      getMenuItemById: (id: string) => findMenuItemById(items, id),
    }
  }

  return {
    getCurrentAppMenu: () => currentAppMenu,
    setCurrentAppMenu: (menu: FakeMenu | null) => {
      currentAppMenu = menu
    },
    setApplicationMenuCalls,
    handlers,
    appListeners,
    setFocusedWindow: (window: BrowserWindow | null) => {
      focusedWindow = window
    },
    getFocusedWindow: () => focusedWindow,
    buildMenu,
  }
})

vi.mock('electron', () => ({
  app: {
    getName: () => 'Pact',
    on: (event: string, listener: (...args: unknown[]) => void) => {
      const set = harness.appListeners.get(event) ?? new Set()
      set.add(listener)
      harness.appListeners.set(event, set)
    },
    removeListener: (event: string, listener: (...args: unknown[]) => void) => {
      harness.appListeners.get(event)?.delete(listener)
    },
  },
  BrowserWindow: {
    getFocusedWindow: () => harness.getFocusedWindow(),
  },
  ipcMain: {
    handle: (channel: string, listener: (event: TrustedIpcEvent, input?: unknown) => unknown) => {
      harness.handlers.set(channel, listener)
    },
    removeHandler: (channel: string) => {
      harness.handlers.delete(channel)
    },
  },
  Menu: {
    getApplicationMenu: () => harness.getCurrentAppMenu(),
    setApplicationMenu: (menu: FakeMenu | null) => {
      harness.setCurrentAppMenu(menu)
      harness.setApplicationMenuCalls.push(menu)
    },
    buildFromTemplate: (template: Array<MenuItemConstructorOptions | FakeMenuItem>) =>
      harness.buildMenu(template),
    sendActionToFirstResponder: vi.fn<() => void>(),
  },
}))

beforeEach(() => {
  harness.setCurrentAppMenu(
    harness.buildMenu([
      { role: 'appMenu', submenu: [{ role: 'about' }, { role: 'quit' }] },
      { role: 'editMenu', submenu: [{ role: 'undo' }, { role: 'redo' }] },
    ]),
  )
  harness.setApplicationMenuCalls.length = 0
  harness.handlers.clear()
  harness.appListeners.clear()
  harness.setFocusedWindow(null)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ApplicationMenu locale hot-rebuilding', () => {
  it('releases prior diagnostic menu items on setLocale and updates Pact menu labels cleanly', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const trust = createRendererTrust({ isPackaged: true })
    const window = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      webContents: Object.assign(new EventEmitter(), {
        mainFrame: { url: 'app://bundle/index.html' },
        getURL: () => 'app://bundle/index.html',
        isDestroyed: () => false,
        send: vi.fn<() => void>(),
      }),
    })
    const unregisterWindow = trust.registerWindow(window)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled test double for BrowserWindow focus surface.
    const browserWindow = window as unknown as BrowserWindow
    harness.setFocusedWindow(browserWindow)

    // Mirrors DiagnosticLogs.createMenuItem's <= 2 live debug item capacity invariant.
    const liveDebugItems = new Set<FakeMenuItem>()
    let debugEnabled = true
    const createDiagnosticItem = (locale: 'en' | 'zh-Hans') => {
      if (liveDebugItems.size >= 2) {
        throw new Error('Diagnostics menu capacity exceeded.')
      }
      const { t } = createNativeTranslator(locale)
      const debugItem: FakeMenuItem = {
        label: t('native.menu.debug_logging_30m'),
        type: 'checkbox',
        checked: debugEnabled,
        click: () => {
          debugEnabled = !debugEnabled
        },
      }
      liveDebugItems.add(debugItem)
      const submenu = harness.buildMenu([
        { label: t('native.menu.open_logs_folder'), click: () => undefined },
        debugItem,
      ])
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled MenuItem double.
      const item = {
        label: t('native.menu.diagnostics'),
        submenu,
        click: () => undefined,
      } as unknown as MenuItem
      return {
        item,
        release: () => {
          liveDebugItems.delete(debugItem)
        },
      }
    }

    const menuOwner = new ApplicationMenu(trust, createDiagnosticItem, () => undefined, 'en')
    try {
      menuOwner.attachWindow(browserWindow)
      expect(liveDebugItems.size).toBe(2)

      const initialMenu = harness.getCurrentAppMenu()!
      const initialAppItems = initialMenu.items[0]!.submenu!.items.map((item) => item.label)
      expect(initialAppItems).toContain('Check for Updates…')
      const initialDiagnostics = initialMenu.items.at(-1)!
      expect(initialDiagnostics.label).toBe('Diagnostics')
      expect(initialDiagnostics.submenu!.items[1]!.checked).toBe(true)

      // Toggle locales repeatedly without ever exceeding DiagnosticLogs' 2-item capacity.
      menuOwner.setLocale('zh-Hans')
      expect(liveDebugItems.size).toBe(2)
      const zhMenu = harness.getCurrentAppMenu()!
      expect(zhMenu.items[0]!.submenu!.items.map((item) => item.label)).toContain('检查更新…')
      const zhDiagnostics = zhMenu.items.at(-1)!
      expect(zhDiagnostics.label).toBe('诊断')
      expect(zhDiagnostics.submenu!.items.map((item) => item.label)).toEqual([
        '打开日志文件夹',
        '调试日志（30 分钟）',
      ])
      expect(zhDiagnostics.submenu!.items[1]!.checked).toBe(true)

      // Activate Composer focus and verify Composer Undo/Redo labels are localized too.
      const stateHandler = harness.handlers.get(IPC_CHANNELS.composerEditingState)!
      const ipcEvent: TrustedIpcEvent = {
        sender: window.webContents,
        senderFrame: window.webContents.mainFrame,
      }
      expect(
        stateHandler(ipcEvent, {
          ownerId: crypto.randomUUID(),
          focused: true,
          editable: true,
          composing: false,
          canUndo: true,
          canRedo: false,
        }),
      ).toEqual({ ok: true, value: { ready: true } })
      const composerZhMenu = harness.getCurrentAppMenu()!
      expect(composerZhMenu.getMenuItemById('pact-composer-undo')?.label).toBe('撤销')
      expect(composerZhMenu.getMenuItemById('pact-composer-redo')?.label).toBe('重做')

      // Switch back to English and verify Composer menu rebuilds cleanly.
      menuOwner.setLocale('en')
      expect(liveDebugItems.size).toBe(2)
      const composerEnMenu = harness.getCurrentAppMenu()!
      expect(composerEnMenu.getMenuItemById('pact-composer-undo')?.label).toBe('Undo')
      expect(composerEnMenu.getMenuItemById('pact-composer-redo')?.label).toBe('Redo')
      expect(composerEnMenu.items.at(-1)!.label).toBe('Diagnostics')
    } finally {
      menuOwner.dispose()
      unregisterWindow()
    }
    expect(liveDebugItems.size).toBe(0)
  })

  it('strips Cmd/Ctrl+W from Close Window (R01), removes native zoom roles (R11), strips reload accelerators, and dispatches Settings…', () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin')
    const closeSpy = vi.fn<() => void>()
    const reloadSpy = vi.fn<() => void>()
    const reloadIgnoringCacheSpy = vi.fn<() => void>()
    const openSettingsSpy = vi.fn<() => void>()

    harness.setCurrentAppMenu(
      harness.buildMenu([
        { role: 'appMenu', submenu: [{ role: 'about' }, { role: 'quit' }] },
        { role: 'editMenu', submenu: [{ role: 'undo' }, { role: 'redo' }] },
        {
          label: 'View',
          submenu: [
            { label: 'Reload', role: 'reload', accelerator: 'CommandOrControl+R' },
            { label: 'Force Reload', role: 'forceReload', accelerator: 'CommandOrControl+Shift+R' },
            { label: 'Zoom In', role: 'zoomIn', accelerator: 'CommandOrControl+Plus' },
            { label: 'Zoom Out', role: 'zoomOut', accelerator: 'CommandOrControl+-' },
            { label: 'Actual Size', role: 'resetZoom', accelerator: 'CommandOrControl+0' },
          ],
        },
        {
          role: 'windowMenu',
          submenu: [{ label: 'Close', role: 'close', accelerator: 'CommandOrControl+W' }],
        },
      ]),
    )

    const trust = createRendererTrust({ isPackaged: true })
    const window = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      close: closeSpy,
      reload: reloadSpy,
      webContents: Object.assign(new EventEmitter(), {
        mainFrame: { url: 'app://bundle/index.html' },
        getURL: () => 'app://bundle/index.html',
        isDestroyed: () => false,
        reloadIgnoringCache: reloadIgnoringCacheSpy,
        send: vi.fn<() => void>(),
      }),
    })
    const unregisterWindow = trust.registerWindow(window)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled BrowserWindow test double.
    const browserWindow = window as unknown as BrowserWindow
    harness.setFocusedWindow(browserWindow)

    const menuOwner = new ApplicationMenu(
      trust,
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled MenuItem double.
      () => ({ label: 'Diagnostics', click: () => undefined }) as unknown as MenuItem,
      () => undefined,
      openSettingsSpy,
      'en',
    )
    try {
      const built = harness.getCurrentAppMenu()!
      const closeItem = built.getMenuItemById('pact-window-close')
      expect(closeItem).toBeDefined()
      expect(closeItem?.label).toBe('Close Window')
      expect(closeItem?.role).toBeUndefined()
      expect(closeItem?.accelerator).toBeUndefined()
      // Clicking the menu item still closes the window explicitly.
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled click invocation.
      closeItem?.click({} as MenuItem, browserWindow, {})
      expect(closeSpy).toHaveBeenCalledTimes(1)

      // View menu stripped zoom roles and removed reload accelerators.
      const viewMenu = built.items.find((item) => item.label === 'View')!
      expect(viewMenu.submenu!.items.map((item) => item.label)).toEqual(['Reload', 'Force Reload'])
      for (const item of viewMenu.submenu!.items) {
        expect(item.role).toBeUndefined()
        expect(item.accelerator).toBeUndefined()
      }

      // Settings… item dispatches openSettings callback and localizes to zh-Hans without accelerator hijack.
      const settingsItem = built.getMenuItemById('pact-open-settings')
      expect(settingsItem?.label).toBe('Settings…')
      expect(settingsItem?.accelerator).toBeUndefined()
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled click invocation.
      settingsItem?.click({} as MenuItem, browserWindow, {})
      expect(openSettingsSpy).toHaveBeenCalledTimes(1)

      menuOwner.setLocale('zh-Hans')
      const zhBuilt = harness.getCurrentAppMenu()!
      expect(zhBuilt.getMenuItemById('pact-open-settings')?.label).toBe('设置…')
      expect(zhBuilt.getMenuItemById('pact-window-close')?.label).toBe('关闭窗口')
    } finally {
      menuOwner.dispose()
      unregisterWindow()
    }
  })
})
