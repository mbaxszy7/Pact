import { Check, ChevronDown, Code2, Copy, FolderOpen, LoaderCircle } from 'lucide-react'
import { useCallback, useEffect, useId, useRef, useState } from 'react'

import type {
  ExternalEditorEntry,
  ExternalEditorId,
  ExternalEditorListResult,
  ExternalEditorOpenInput,
  PersistableExternalEditorId,
} from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { useIsRemoteHost } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'

const EDITOR_LIST_STALE_MS = 60_000

interface EditorStoreState {
  snapshot?: ExternalEditorListResult | undefined
  fetchedAt: number
  inFlight?: Promise<ExternalEditorListResult | undefined> | undefined
  listeners: Set<() => void>
}

const storesByBridge = new WeakMap<object, EditorStoreState>()
const fallbackStore: EditorStoreState = { fetchedAt: 0, listeners: new Set() }

function getEditorStore(): EditorStoreState {
  const bridge = typeof window !== 'undefined' ? window.pact : undefined
  if (!bridge || typeof bridge !== 'object') return fallbackStore
  let store = storesByBridge.get(bridge)
  if (!store) {
    store = { fetchedAt: 0, listeners: new Set() }
    storesByBridge.set(bridge, store)
  }
  return store
}

function notifyStore(store: EditorStoreState): void {
  for (const listener of store.listeners) listener()
}

async function fetchInstalledEditors(
  refresh: boolean,
): Promise<ExternalEditorListResult | undefined> {
  const bridge = typeof window !== 'undefined' ? window.pact : undefined
  if (typeof bridge?.listInstalledEditors !== 'function') return undefined
  const store = getEditorStore()
  if (!refresh && store.snapshot && Date.now() - store.fetchedAt < EDITOR_LIST_STALE_MS) {
    return store.snapshot
  }
  if (!refresh && store.inFlight) return store.inFlight
  const request = bridge
    .listInstalledEditors(refresh ? { refresh: true } : {})
    .then((result) => {
      if (result.ok) {
        store.snapshot = result.value
        store.fetchedAt = Date.now()
        notifyStore(store)
        return result.value
      }
      return store.snapshot
    })
    .catch(() => store.snapshot)
    .finally(() => {
      if (store.inFlight === request) store.inFlight = undefined
    })
  store.inFlight = request
  return request
}

function fileManagerActionLabel(
  targetKind: 'directory' | 'file',
  platform: string | undefined,
  t: I18nRuntime['t'],
): string {
  if (targetKind === 'directory') {
    if (platform === 'darwin') return t('editor.open_dir_mac')
    if (platform === 'win32') return t('editor.open_dir_win')
    return t('editor.open_dir_other')
  }
  if (platform === 'darwin') return t('editor.reveal_file_mac')
  if (platform === 'win32') return t('editor.reveal_file_win')
  return t('editor.reveal_file_other')
}

export interface UseInstalledEditorsResult {
  readonly availableIdes: readonly ExternalEditorEntry[]
  readonly preferredEditor: PersistableExternalEditorId | null
  readonly primaryEditor: ExternalEditorEntry | undefined
  readonly platform: string | undefined
  readonly opening: boolean
  readonly supported: boolean
  readonly refresh: () => Promise<void>
  readonly openTarget: (
    input: Omit<ExternalEditorOpenInput, 'editorId'> & { readonly editorId: ExternalEditorId },
    editorName: string,
    onNotice?: (message: string) => void,
  ) => Promise<boolean>
}

export function useInstalledEditors(
  enabled = true,
  fallbackPlatform?: string,
): UseInstalledEditorsResult {
  const { t } = useI18n()
  const [, setVersion] = useState(0)
  const [opening, setOpening] = useState(false)
  const mountedRef = useRef(true)
  const store = getEditorStore()
  const supported =
    typeof window !== 'undefined' &&
    typeof window.pact?.listInstalledEditors === 'function' &&
    typeof window.pact?.openInEditor === 'function'

  useEffect(() => {
    mountedRef.current = true
    const bump = (): void => {
      if (mountedRef.current) setVersion((v) => v + 1)
    }
    store.listeners.add(bump)
    if (enabled && supported && !store.snapshot) {
      void fetchInstalledEditors(false)
    }
    return () => {
      mountedRef.current = false
      store.listeners.delete(bump)
    }
  }, [enabled, supported, store])

  const refresh = useCallback(async (): Promise<void> => {
    if (!supported) return
    await fetchInstalledEditors(true)
  }, [supported])

  const openTarget = useCallback(
    async (
      input: Omit<ExternalEditorOpenInput, 'editorId'> & { readonly editorId: ExternalEditorId },
      editorName: string,
      onNotice?: (message: string) => void,
    ): Promise<boolean> => {
      const bridge = typeof window !== 'undefined' ? window.pact : undefined
      if (typeof bridge?.openInEditor !== 'function') return false
      setOpening(true)
      try {
        const result = await bridge.openInEditor(input)
        if (!mountedRef.current) return result.ok
        if (!result.ok) {
          onNotice?.(result.error.message || t('editor.open_failed', { editor: editorName }))
          return false
        }
        if (
          result.value.preferenceStatus === 'persisted' ||
          result.value.preferenceStatus === 'unchanged'
        ) {
          const currentStore = getEditorStore()
          if (currentStore.snapshot) {
            currentStore.snapshot = {
              ...currentStore.snapshot,
              preferredEditor: result.value.preferredEditor,
              preferenceStatus: 'known',
            }
            notifyStore(currentStore)
          }
        }
        if (result.value.locationDegraded) {
          onNotice?.(t('editor.location_degraded', { editor: editorName }))
        }
        return true
      } catch {
        if (mountedRef.current) onNotice?.(t('editor.open_failed', { editor: editorName }))
        return false
      } finally {
        if (mountedRef.current) setOpening(false)
      }
    },
    [t],
  )

  const snapshot = store.snapshot
  const platform = snapshot?.platform ?? fallbackPlatform
  const availableIdes = (snapshot?.editors ?? []).filter(
    (entry) => entry.id !== 'file-manager' && entry.available,
  )
  const preferredEditor = snapshot?.preferredEditor ?? null
  const primaryEditor =
    (preferredEditor ? availableIdes.find((entry) => entry.id === preferredEditor) : undefined) ??
    availableIdes[0]

  return {
    availableIdes,
    preferredEditor,
    primaryEditor,
    platform,
    opening,
    supported,
    refresh,
    openTarget,
  }
}

export interface OpenInSplitButtonProps {
  readonly projectId: string
  readonly sessionId?: string | undefined
  readonly worktreeId?: string | undefined
  readonly targetKind: 'directory' | 'file'
  readonly relativePath?: string | undefined
  readonly line?: number | undefined
  readonly column?: number | undefined
  readonly copyText?: string | undefined
  readonly platform?: string | undefined
  readonly disabled?: boolean | undefined
  readonly onNotice?: ((message: string) => void) | undefined
}

export function OpenInSplitButton({
  projectId,
  sessionId,
  worktreeId,
  targetKind,
  relativePath,
  line,
  column,
  copyText,
  platform: fallbackPlatform,
  disabled = false,
  onNotice,
}: OpenInSplitButtonProps): React.JSX.Element | null {
  const { t } = useI18n()
  const isRemoteHost = useIsRemoteHost()
  const { availableIdes, primaryEditor, platform, opening, supported, refresh, openTarget } =
    useInstalledEditors(!isRemoteHost, fallbackPlatform)
  const [menuOpen, setMenuOpen] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const menuId = useId()

  useEffect(() => {
    if (!menuOpen) return undefined
    const handlePointerDown = (event: MouseEvent): void => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setMenuOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        setMenuOpen(false)
        triggerRef.current?.focus()
        return
      }
      if (
        event.key === 'ArrowDown' ||
        event.key === 'ArrowUp' ||
        event.key === 'Home' ||
        event.key === 'End'
      ) {
        const items = menuRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')
        if (!items || items.length === 0) return
        event.preventDefault()
        const list = [...items]
        const current = list.findIndex((item) => item === document.activeElement)
        const nextIndex =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? list.length - 1
              : event.key === 'ArrowDown'
                ? (current + 1 + list.length) % list.length
                : (current <= 0 ? list.length : current) - 1
        list[nextIndex]?.focus()
      }
    }
    window.addEventListener('mousedown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    return () => {
      window.removeEventListener('mousedown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
    }
  }, [menuOpen])

  if (isRemoteHost || !supported) return null
  if (targetKind === 'file' && !relativePath) return null

  const fileManagerLabel = fileManagerActionLabel(targetKind, platform, t)
  const primaryId: ExternalEditorId = primaryEditor?.id ?? 'file-manager'
  const primaryName = primaryEditor?.name ?? fileManagerLabel
  const showDropdown = availableIdes.length > 0 || Boolean(copyText)

  const handleLaunch = (editorId: ExternalEditorId, editorName: string): void => {
    setMenuOpen(false)
    void openTarget(
      {
        editorId,
        projectId,
        ...(sessionId ? { sessionId } : {}),
        ...(worktreeId ? { worktreeId } : {}),
        targetKind,
        ...(targetKind === 'file' && relativePath ? { relativePath } : {}),
        ...(targetKind === 'file' && line !== undefined ? { line } : {}),
        ...(targetKind === 'file' && line !== undefined && column !== undefined ? { column } : {}),
        persistPreference: editorId !== 'file-manager',
      },
      editorName,
      onNotice,
    )
  }

  const handleCopyPath = async (): Promise<void> => {
    if (!copyText) return
    setMenuOpen(false)
    try {
      await navigator.clipboard.writeText(copyText)
    } catch {
      // Clipboard write unavailable.
    }
  }

  return (
    <div
      ref={containerRef}
      className="relative inline-flex shrink-0 items-center"
      onBlur={(event) => {
        if (
          menuOpen &&
          event.relatedTarget instanceof Node &&
          !containerRef.current?.contains(event.relatedTarget)
        ) {
          setMenuOpen(false)
        }
      }}
    >
      <div className="inline-flex h-7 items-center overflow-hidden rounded-lg border border-border bg-surface-raised text-caption">
        <button
          type="button"
          disabled={disabled || opening}
          title={
            primaryId === 'file-manager'
              ? fileManagerLabel
              : t('editor.open_in', { editor: primaryName })
          }
          aria-label={
            primaryId === 'file-manager'
              ? fileManagerLabel
              : t('editor.open_in_aria', { editor: primaryName })
          }
          onClick={() => handleLaunch(primaryId, primaryName)}
          className="pact-pressable inline-flex h-full cursor-pointer items-center gap-1.5 px-2 font-medium text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
        >
          {opening ? (
            <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin text-secondary" />
          ) : primaryId === 'file-manager' ? (
            <FolderOpen aria-hidden="true" className="size-3.5 text-secondary" strokeWidth={1.75} />
          ) : (
            <Code2 aria-hidden="true" className="size-3.5 text-secondary" strokeWidth={1.75} />
          )}
          <span className="max-w-28 truncate">{primaryName}</span>
        </button>
        {showDropdown ? (
          <>
            <span aria-hidden="true" className="h-3.5 w-px bg-border" />
            <button
              ref={triggerRef}
              type="button"
              disabled={disabled || opening}
              aria-label={t('editor.choose_editor_aria')}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-controls={menuOpen ? menuId : undefined}
              onClick={() => {
                setMenuOpen((current) => {
                  const next = !current
                  if (next) void refresh()
                  return next
                })
              }}
              className="pact-pressable grid h-full w-6 cursor-pointer place-items-center text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
            >
              <ChevronDown
                aria-hidden="true"
                className={`size-3 transition-transform duration-150 ${menuOpen ? 'rotate-180' : ''}`}
                strokeWidth={1.9}
              />
            </button>
          </>
        ) : null}
      </div>

      {menuOpen ? (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={t('editor.menu_aria')}
          className="absolute top-8 right-0 z-40 w-48 rounded-xl border border-border-strong bg-menu-surface p-1 text-caption shadow-popover"
        >
          {availableIdes.map((editor) => {
            const isPreferred = editor.id === primaryEditor?.id
            return (
              <button
                key={editor.id}
                type="button"
                role="menuitem"
                onClick={() => handleLaunch(editor.id, editor.name)}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-primary transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
              >
                <span className="grid size-3.5 shrink-0 place-items-center text-focus">
                  {isPreferred ? (
                    <Check aria-hidden="true" className="size-3.5" strokeWidth={2} />
                  ) : null}
                </span>
                <Code2
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-secondary"
                  strokeWidth={1.75}
                />
                <span className="min-w-0 flex-1 truncate font-medium">{editor.name}</span>
              </button>
            )
          })}
          {availableIdes.length > 0 ? (
            <>
              <div className="my-1 border-t border-border" />
              <button
                type="button"
                role="menuitem"
                onClick={() => handleLaunch('file-manager', fileManagerLabel)}
                className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
              >
                <FolderOpen aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
                <span className="min-w-0 flex-1 truncate">{fileManagerLabel}</span>
              </button>
            </>
          ) : null}
          {copyText ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => void handleCopyPath()}
              className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus"
            >
              <Copy aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0 flex-1 truncate">{t('editor.copy_path')}</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
