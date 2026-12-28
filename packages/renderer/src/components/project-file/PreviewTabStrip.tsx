import {
  BarChart3,
  Code2,
  FileCode2,
  FileText,
  FileWarning,
  Image as ImageIcon,
  Pin,
  PinOff,
  Sparkles,
  X,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { previewTabKindBadge, type PreviewTab } from '../../app/preview-tabs'
import { useI18n } from '../../i18n/LocaleProvider'

export interface PreviewWorkbenchStripProps {
  tabs: readonly PreviewTab[]
  activeTabId: string | undefined
  leadingSlot?: React.ReactNode | undefined
  onSelectTab: (tabId: string) => void
  onPinTab: (tabId: string, pinned?: boolean) => void
  onCloseTab: (tabId: string) => void
  onCloseOtherTabs: (tabId: string) => void
  onCloseTabsToRight: (tabId: string) => void
}

function TabIcon({ tab }: { tab: PreviewTab }): React.JSX.Element {
  const badge = previewTabKindBadge(tab)
  if (badge === 'html') {
    return (
      <Code2
        aria-hidden="true"
        className="size-3.5 shrink-0 text-status-info-foreground"
        strokeWidth={1.75}
      />
    )
  }
  if (badge === 'md') {
    return (
      <FileText
        aria-hidden="true"
        className="size-3.5 shrink-0 text-status-ready-foreground"
        strokeWidth={1.75}
      />
    )
  }
  if (badge === 'image' || badge === 'svg') {
    return (
      <ImageIcon
        aria-hidden="true"
        className="size-3.5 shrink-0 text-secondary"
        strokeWidth={1.75}
      />
    )
  }
  if (badge === 'binary') {
    return (
      <FileWarning
        aria-hidden="true"
        className="size-3.5 shrink-0 text-status-warning-foreground"
        strokeWidth={1.75}
      />
    )
  }
  if (badge === 'chart') {
    return (
      <BarChart3
        aria-hidden="true"
        className="size-3.5 shrink-0 text-status-info-foreground"
        strokeWidth={1.75}
      />
    )
  }
  if (badge === 'mermaid') {
    return (
      <Sparkles
        aria-hidden="true"
        className="size-3.5 shrink-0 text-status-info-foreground"
        strokeWidth={1.75}
      />
    )
  }
  return (
    <FileCode2 aria-hidden="true" className="size-3.5 shrink-0 text-secondary" strokeWidth={1.75} />
  )
}

export function PreviewTabStrip({
  tabs,
  activeTabId,
  leadingSlot,
  onSelectTab,
  onPinTab,
  onCloseTab,
  onCloseOtherTabs,
  onCloseTabsToRight,
}: PreviewWorkbenchStripProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [contextMenu, setContextMenu] = useState<
    { tabId: string; x: number; y: number } | undefined
  >(undefined)
  const menuRef = useRef<HTMLDivElement>(null)
  const activeTabElRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    if (!activeTabId || tabs.length === 0) return
    const el = activeTabElRef.current
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' })
    }
  }, [activeTabId, tabs.length])

  useEffect(() => {
    if (!contextMenu) return undefined
    const onPointerDown = (event: MouseEvent): void => {
      if (
        menuRef.current &&
        event.target instanceof Node &&
        !menuRef.current.contains(event.target)
      ) {
        setContextMenu(undefined)
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setContextMenu(undefined)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [contextMenu])

  if (tabs.length === 0 && !leadingSlot) return null

  const contextTab = contextMenu ? tabs.find((tab) => tab.id === contextMenu.tabId) : undefined
  const contextTabIndex = contextTab ? tabs.findIndex((tab) => tab.id === contextTab.id) : -1

  return (
    <div
      data-pact-preview-tab-strip
      className="relative flex h-9 shrink-0 items-center gap-1 border-b border-border bg-surface-muted/45 px-2"
    >
      {leadingSlot}
      <div
        role="tablist"
        aria-label={t('file.preview.tabs_aria')}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {tabs.map((tab) => {
          const isActive = tab.id === activeTabId
          return (
            <div
              key={tab.id}
              ref={isActive ? activeTabElRef : undefined}
              data-pact-preview-tab={tab.id}
              data-active={isActive ? 'true' : 'false'}
              data-pinned={tab.pinned ? 'true' : 'false'}
              className={`group flex h-7 max-w-[196px] shrink-0 items-center gap-1 rounded-lg border pr-1 text-[11.5px] transition-colors ${
                isActive
                  ? 'border-border bg-surface text-primary shadow-xs'
                  : 'border-transparent text-secondary hover:bg-surface-muted/80 hover:text-primary'
              }`}
              onContextMenu={(event) => {
                event.preventDefault()
                setContextMenu({ tabId: tab.id, x: event.clientX, y: event.clientY })
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isActive}
                title={
                  tab.pinned
                    ? `${tab.subtitle} · ${t('file.preview.tab_pinned_title')}`
                    : `${tab.subtitle} · ${t('file.preview.tab_preview_title')}`
                }
                className="flex h-full min-w-0 flex-1 cursor-pointer items-center gap-1.5 pl-2 text-left focus-visible:outline-2 focus-visible:outline-focus"
                onClick={() => onSelectTab(tab.id)}
                onDoubleClick={() => onPinTab(tab.id)}
                onAuxClick={(event) => {
                  if (event.button === 1) {
                    event.preventDefault()
                    onCloseTab(tab.id)
                  }
                }}
              >
                <TabIcon tab={tab} />
                <span
                  className={`truncate font-medium ${tab.transient && !tab.pinned ? 'italic' : ''}`}
                >
                  {tab.title}
                </span>
                {tab.dirtyOnDisk ? (
                  <span
                    data-pact-tab-dirty-dot
                    aria-hidden="true"
                    className="size-1.5 shrink-0 rounded-full bg-status-info"
                  />
                ) : tab.pinned ? (
                  <Pin
                    data-pact-tab-pinned-icon
                    aria-hidden="true"
                    className="size-2.5 shrink-0 text-tertiary"
                    strokeWidth={1.75}
                  />
                ) : null}
              </button>
              <button
                type="button"
                data-pact-preview-tab-close={tab.id}
                aria-label={t('file.preview.tab_close_aria', { title: tab.title })}
                className={`pact-pressable grid size-4 shrink-0 cursor-pointer place-items-center rounded text-tertiary transition-opacity hover:bg-surface-muted hover:text-primary ${
                  isActive ? 'opacity-75 hover:opacity-100' : 'opacity-0 group-hover:opacity-100'
                }`}
                onClick={(event) => {
                  event.stopPropagation()
                  onCloseTab(tab.id)
                }}
              >
                <X aria-hidden="true" className="size-3" strokeWidth={2} />
              </button>
            </div>
          )
        })}
      </div>

      {contextMenu && contextTab ? (
        <div
          ref={menuRef}
          role="menu"
          aria-label={t('file.preview.tab_menu_aria', { title: contextTab.title })}
          data-pact-preview-tab-menu
          style={{ left: `${Math.max(8, contextMenu.x - 160)}px`, top: `${contextMenu.y + 4}px` }}
          className="fixed z-50 w-48 space-y-0.5 rounded-[14px] border border-border-strong bg-menu-surface p-1.5 text-caption shadow-popover"
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-primary hover:bg-surface-muted"
            onClick={() => {
              onPinTab(contextTab.id)
              setContextMenu(undefined)
            }}
          >
            {contextTab.pinned ? (
              <PinOff aria-hidden="true" className="size-3.5 text-secondary" strokeWidth={1.75} />
            ) : (
              <Pin aria-hidden="true" className="size-3.5 text-secondary" strokeWidth={1.75} />
            )}
            <span>
              {contextTab.pinned ? t('file.preview.tab_unpin') : t('file.preview.tab_pin')}
            </span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-primary hover:bg-surface-muted"
            onClick={() => {
              onCloseTab(contextTab.id)
              setContextMenu(undefined)
            }}
          >
            <X aria-hidden="true" className="size-3.5 text-secondary" strokeWidth={1.75} />
            <span>{t('file.preview.tab_close')}</span>
          </button>
          {tabs.length > 1 ? (
            <button
              type="button"
              role="menuitem"
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-primary hover:bg-surface-muted"
              onClick={() => {
                onCloseOtherTabs(contextTab.id)
                setContextMenu(undefined)
              }}
            >
              <span>{t('file.preview.tab_close_others')}</span>
            </button>
          ) : null}
          {contextTabIndex >= 0 && contextTabIndex < tabs.length - 1 ? (
            <button
              type="button"
              role="menuitem"
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-primary hover:bg-surface-muted"
              onClick={() => {
                onCloseTabsToRight(contextTab.id)
                setContextMenu(undefined)
              }}
            >
              <span>{t('file.preview.tab_close_right')}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
