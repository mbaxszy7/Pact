import {
  AlertTriangle,
  Check,
  Copy,
  FolderOpen,
  Grid2x2,
  Image as ImageIcon,
  Maximize2,
  MoreHorizontal,
  RotateCcw,
  RotateCw,
  X,
} from 'lucide-react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { formatLocalImageBytes, type ProjectImage } from '@pact/contracts'

import { useIsRemoteHost } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import {
  invalidateWorkspaceImageCacheKey,
  LocalImageLightbox,
  markWorkspaceImageMediaSettled,
  readCachedWorkspaceImage,
  registerDeferredWorkspaceImageWaiter,
  subscribeRemoteMediaLifecycle,
  subscribeSharedProjectImageRead,
  subscribeWorkspaceImageCacheEviction,
  type WorkspaceImageReadOutcome,
} from '../conversation/rich-media/WorkspaceImageEmbed'
import { ScrollArea } from '../ui/ScrollArea'

function fileNameOf(path: string): string {
  const parts = path.split(/[\\/]/u).filter(Boolean)
  return parts.at(-1) ?? path
}

const MIME_SHORT_LABELS: Record<ProjectImage['mimeType'], string> = {
  'image/png': 'PNG',
  'image/jpeg': 'JPEG',
  'image/webp': 'WEBP',
  'image/gif': 'GIF',
  'image/avif': 'AVIF',
  'image/bmp': 'BMP',
  'image/x-icon': 'ICO',
}

function formatMimeShort(mimeType: string | undefined): string | undefined {
  if (!mimeType) return undefined
  if (mimeType === 'image/svg+xml') return 'SVG'
  return (MIME_SHORT_LABELS as Record<string, string | undefined>)[mimeType]
}

export function revealLabelForPlatform(
  platform: string | undefined,
  t: ReturnType<typeof useI18n>['t'],
): string {
  if (platform === 'darwin') return t('editor.reveal_file_mac')
  if (platform === 'win32') return t('editor.reveal_file_win')
  return t('editor.reveal_file_other')
}

export function ImageMoreMenu({
  displayPath,
  metaLine,
  sessionId,
  projectId,
  worktreeId,
  platform,
  showCheckerboardOption,
  checkerboard,
  onToggleCheckerboard,
  onReload,
  onNotice,
}: {
  displayPath: string
  metaLine?: string | undefined
  sessionId?: string | undefined
  projectId?: string | undefined
  worktreeId?: string | undefined
  platform?: string | undefined
  showCheckerboardOption: boolean
  checkerboard: boolean
  onToggleCheckerboard: () => void
  onReload: () => void
  onNotice?: ((message: string) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const isRemoteHost = useIsRemoteHost()
  const [open, setOpen] = useState(false)
  const [copiedPath, setCopiedPath] = useState(false)
  const copiedTimerRef = useRef<number | undefined>(undefined)
  const containerRef = useRef<HTMLDivElement>(null)

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== undefined) window.clearTimeout(copiedTimerRef.current)
    },
    [],
  )
  const canReveal = Boolean(
    !isRemoteHost &&
    sessionId &&
    typeof window !== 'undefined' &&
    typeof window.pact?.revealLocalFile === 'function',
  )

  useEffect(() => {
    if (!open) return undefined
    const onPointerDown = (event: MouseEvent): void => {
      if (
        containerRef.current &&
        event.target instanceof Node &&
        !containerRef.current.contains(event.target)
      ) {
        setOpen(false)
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setOpen(false)
    }
    window.addEventListener('mousedown', onPointerDown)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('mousedown', onPointerDown)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [open])

  const handleCopyPath = async (): Promise<void> => {
    setOpen(false)
    try {
      await navigator.clipboard.writeText(displayPath)
      setCopiedPath(true)
      if (copiedTimerRef.current !== undefined) window.clearTimeout(copiedTimerRef.current)
      copiedTimerRef.current = window.setTimeout(() => {
        copiedTimerRef.current = undefined
        setCopiedPath(false)
      }, 1_600)
    } catch {
      onNotice?.(t('file.image.copy_failed'))
    }
  }

  const handleReveal = async (): Promise<void> => {
    setOpen(false)
    if (!sessionId || !window.pact?.revealLocalFile) return
    try {
      const result = await window.pact.revealLocalFile({
        sessionId,
        path: displayPath,
        ...(projectId ? { projectId } : {}),
        ...(worktreeId ? { worktreeId } : {}),
      })
      if (!result.ok) {
        onNotice?.(result.error.message)
      }
    } catch {
      onNotice?.(t('file.preview.unavailable'))
    }
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-pact-image-more-trigger
        data-pact-copied={copiedPath ? 'true' : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={copiedPath ? t('file.image.copied_path') : t('file.image.more_aria')}
        title={copiedPath ? t('file.image.copied_path') : t('file.image.more_title')}
        className={`pact-pressable grid size-8 cursor-pointer place-items-center rounded-control hover:bg-surface-muted hover:text-primary ${
          copiedPath
            ? 'text-status-ready-foreground'
            : open
              ? 'bg-surface-muted text-primary'
              : 'text-secondary'
        }`}
        onClick={() => setOpen((current) => !current)}
      >
        {copiedPath ? (
          <Check aria-hidden="true" className="size-4" strokeWidth={2} />
        ) : (
          <MoreHorizontal aria-hidden="true" className="size-4" strokeWidth={1.75} />
        )}
      </button>

      {open ? (
        <div
          role="menu"
          data-pact-image-more-menu
          className="absolute top-9 right-0 z-30 w-60 space-y-0.5 rounded-[14px] border border-border-strong bg-menu-surface p-2 text-caption shadow-popover"
        >
          <button
            type="button"
            role="menuitem"
            className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-primary transition-colors hover:bg-surface-muted"
            onClick={() => void handleCopyPath()}
          >
            <Copy
              aria-hidden="true"
              className="size-3.5 shrink-0 text-secondary"
              strokeWidth={1.75}
            />
            <span>{t('file.image.copy_path')}</span>
          </button>
          {canReveal ? (
            <button
              type="button"
              role="menuitem"
              className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-primary transition-colors hover:bg-surface-muted"
              onClick={() => void handleReveal()}
            >
              <FolderOpen
                aria-hidden="true"
                className="size-3.5 shrink-0 text-secondary"
                strokeWidth={1.75}
              />
              <span>{revealLabelForPlatform(platform, t)}</span>
            </button>
          ) : null}
          {showCheckerboardOption ? (
            <button
              type="button"
              role="menuitemcheckbox"
              aria-checked={checkerboard}
              className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-2 text-left text-primary transition-colors hover:bg-surface-muted"
              onClick={() => {
                onToggleCheckerboard()
                setOpen(false)
              }}
            >
              <span className="flex items-center gap-2.5">
                <Grid2x2
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-secondary"
                  strokeWidth={1.75}
                />
                <span>{t('file.image.checkerboard')}</span>
              </span>
              {checkerboard ? (
                <Check
                  aria-hidden="true"
                  className="size-3.5 text-status-info-foreground"
                  strokeWidth={2.2}
                />
              ) : null}
            </button>
          ) : null}
          <button
            type="button"
            role="menuitem"
            className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-primary transition-colors hover:bg-surface-muted"
            onClick={() => {
              setOpen(false)
              onReload()
            }}
          >
            <RotateCw
              aria-hidden="true"
              className="size-3.5 shrink-0 text-secondary"
              strokeWidth={1.75}
            />
            <span>{t('file.image.reload')}</span>
          </button>
          {metaLine ? (
            <div
              data-pact-image-meta-footer
              className="mt-1.5 border-t border-border px-2.5 pt-2 pb-1 font-mono text-caption text-tertiary"
            >
              {metaLine}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export function ProjectImageViewer({
  image,
  targetPath,
  requestId,
  sessionId,
  projectId,
  worktreeId,
  platform,
  dirtyOnDisk = false,
  onClose,
  onRetry,
  onNotice,
}: {
  image: ProjectImage
  targetPath: string
  requestId?: number | undefined
  sessionId?: string | undefined
  projectId?: string | undefined
  worktreeId?: string | undefined
  platform?: string | undefined
  dirtyOnDisk?: boolean | undefined
  onClose: () => void
  onRetry: () => void
  onNotice?: ((message: string) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const imageSrc = image.mediaUrl ?? image.dataUrl ?? ''
  const displayPath = image.absolutePath ?? image.relativePath ?? targetPath
  const subtitlePath =
    image.sourceKind === 'main' || image.sourceKind === 'worktree'
      ? image.relativePath
      : displayPath
  const titleName = fileNameOf((image.relativePath || targetPath).replace(/^\[[^\]]+\]\s*/u, ''))
  const imageKey = `${requestId ?? ''}:${imageSrc}`

  const [viewState, setViewState] = useState<{
    key: string
    zoomMode: 'fit' | 'custom'
    zoomPct: number
    panX: number
    panY: number
    decodeFailed: boolean
  }>({
    key: imageKey,
    zoomMode: 'fit',
    zoomPct: 100,
    panX: 0,
    panY: 0,
    decodeFailed: false,
  })
  const [checkerboard, setCheckerboard] = useState(false)
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const activeDragRef = useRef<{ key: string; stop: () => void } | null>(null)

  useEffect(() => {
    if (activeDragRef.current && activeDragRef.current.key !== imageKey) {
      activeDragRef.current.stop()
    }
    return () => {
      activeDragRef.current?.stop()
    }
  }, [imageKey])

  const currentView =
    viewState.key === imageKey
      ? viewState
      : {
          key: imageKey,
          zoomMode: 'fit' as const,
          zoomPct: 100,
          panX: 0,
          panY: 0,
          decodeFailed: false,
        }

  const updateView = (
    updater: (prev: typeof currentView) => Omit<typeof currentView, 'key'>,
  ): void => {
    setViewState((prev) => {
      const base =
        prev.key === imageKey
          ? prev
          : {
              key: imageKey,
              zoomMode: 'fit' as const,
              zoomPct: 100,
              panX: 0,
              panY: 0,
              decodeFailed: false,
            }
      return { key: imageKey, ...updater(base) }
    })
  }

  const scale = currentView.zoomMode === 'fit' ? 1 : currentView.zoomPct / 100
  const zoomLabel =
    currentView.zoomMode === 'fit' ? t('file.image.zoom_fit') : `${currentView.zoomPct}%`

  const stepZoom = (delta: number): void => {
    updateView((prev) => {
      const basePct = prev.zoomMode === 'fit' ? 100 : prev.zoomPct
      const nextPct = Math.max(50, Math.min(400, basePct + delta))
      if (nextPct === 100 && prev.zoomMode === 'custom') {
        return { ...prev, zoomMode: 'fit', zoomPct: 100, panX: 0, panY: 0 }
      }
      return {
        ...prev,
        zoomMode: 'custom',
        zoomPct: nextPct,
        panX: nextPct <= 100 ? 0 : prev.panX,
        panY: nextPct <= 100 ? 0 : prev.panY,
      }
    })
  }

  const toggleFitZoom = (): void => {
    updateView((prev) =>
      prev.zoomMode === 'fit'
        ? { ...prev, zoomMode: 'custom', zoomPct: 150 }
        : { ...prev, zoomMode: 'fit', zoomPct: 100, panX: 0, panY: 0 },
    )
  }

  const handleMouseDown = (event: React.MouseEvent<HTMLElement>): void => {
    if (scale <= 1 || event.button !== 0) return
    event.preventDefault()
    activeDragRef.current?.stop()
    setDragging(true)
    const startX = event.clientX
    const startY = event.clientY
    const originX = currentView.panX
    const originY = currentView.panY
    let cleaned = false
    const onMove = (moveEvent: MouseEvent): void => {
      const nextX = Math.max(-1200, Math.min(1200, originX + (moveEvent.clientX - startX)))
      const nextY = Math.max(-1200, Math.min(1200, originY + (moveEvent.clientY - startY)))
      updateView((prev) => ({ ...prev, panX: nextX, panY: nextY }))
    }
    const stopDrag = (): void => {
      if (cleaned) return
      cleaned = true
      setDragging(false)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', stopDrag)
      window.removeEventListener('blur', stopDrag)
      if (activeDragRef.current?.stop === stopDrag) {
        activeDragRef.current = null
      }
    }
    activeDragRef.current = { key: imageKey, stop: stopDrag }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', stopDrag)
    window.addEventListener('blur', stopDrag)
  }

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>): void => {
    if (!event.ctrlKey && !event.metaKey) return
    event.preventDefault()
    stepZoom(event.deltaY < 0 ? 25 : -25)
  }

  const metaParts: string[] = []
  if (image.width && image.height) metaParts.push(`${image.width} × ${image.height}`)
  const mimeLabel = formatMimeShort(image.mimeType)
  if (mimeLabel) metaParts.push(mimeLabel)
  metaParts.push(formatLocalImageBytes(image.byteLength))
  const metaLine = metaParts.join(' · ')

  return (
    <>
      <header className="flex shrink-0 items-center justify-between gap-group border-b border-border px-panel py-group">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-status-info-muted text-status-info-foreground">
            <ImageIcon aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <h2 id="project-file-title" className="truncate text-body font-medium text-primary">
              {titleName}
            </h2>
            <p className="mt-0.5 truncate font-mono text-caption text-tertiary" title={displayPath}>
              {subtitlePath}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {dirtyOnDisk ? (
            <button
              type="button"
              data-pact-preview-dirty-reload
              aria-label={t('file.preview.reload_aria')}
              title={t('file.preview.updated_notice')}
              className="pact-pressable relative grid size-8 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
              onClick={onRetry}
            >
              <RotateCw aria-hidden="true" className="size-4" strokeWidth={1.75} />
              <span
                aria-hidden="true"
                className="absolute top-1.5 right-1.5 size-1.5 rounded-full bg-status-info"
              />
            </button>
          ) : null}
          <ImageMoreMenu
            displayPath={displayPath}
            metaLine={metaLine}
            sessionId={sessionId}
            projectId={projectId}
            worktreeId={worktreeId}
            platform={platform}
            showCheckerboardOption={!currentView.decodeFailed}
            checkerboard={checkerboard}
            onToggleCheckerboard={() => setCheckerboard((current) => !current)}
            onReload={onRetry}
            onNotice={onNotice}
          />
          {!currentView.decodeFailed ? (
            <button
              type="button"
              className="pact-pressable grid size-8 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
              aria-label={t('file.image.fullscreen_aria')}
              title={t('file.image.fullscreen_title')}
              onClick={() => setLightboxOpen(true)}
            >
              <Maximize2 aria-hidden="true" className="size-4" strokeWidth={1.75} />
            </button>
          ) : null}
          <button
            type="button"
            className="pact-pressable grid size-8 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
            aria-label={t('file.preview.close_aria')}
            title={t('file.preview.close_title')}
            onClick={onClose}
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        </div>
      </header>

      {currentView.decodeFailed ? (
        <div className="flex min-h-0 flex-1 items-center justify-center p-section">
          <div className="w-full max-w-72 text-center" role="alert">
            <span className="mx-auto grid size-10 place-items-center rounded-pill bg-status-warning-muted text-status-warning-foreground">
              <AlertTriangle aria-hidden="true" className="size-5" strokeWidth={1.65} />
            </span>
            <h3 className="mt-group text-body font-medium text-primary">
              {t('file.image.unavailable')}
            </h3>
            <button
              type="button"
              className="pact-pressable mt-section inline-flex h-9 cursor-pointer items-center gap-2 rounded-control border border-border bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-surface-muted"
              onClick={onRetry}
            >
              <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
              {t('common.retry')}
            </button>
          </div>
        </div>
      ) : (
        <div
          data-pact-image-viewport
          onWheel={handleWheel}
          className={`group relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-5 select-none ${
            checkerboard ? 'pact-image-checkerboard' : 'bg-canvas/40'
          }`}
        >
          <button
            type="button"
            aria-label={titleName}
            onMouseDown={handleMouseDown}
            onDoubleClick={toggleFitZoom}
            onKeyDown={(event) => {
              if (event.key === '+' || event.key === '=') {
                event.preventDefault()
                stepZoom(25)
              } else if (event.key === '-') {
                event.preventDefault()
                stepZoom(-25)
              } else if (event.key === '0') {
                event.preventDefault()
                toggleFitZoom()
              }
            }}
            style={{
              transform: `translate(${currentView.panX}px, ${currentView.panY}px) scale(${scale})`,
              cursor: scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'zoom-in',
            }}
            className={`flex max-h-full max-w-full items-center justify-center border-0 bg-transparent p-0 focus:outline-none ${
              dragging ? '' : 'transition-transform duration-150'
            }`}
          >
            <img
              src={imageSrc}
              alt={titleName}
              draggable={false}
              className="block max-h-[calc(100dvh-12rem)] max-w-full rounded-control object-contain shadow-xs"
              onError={() => updateView((prev) => ({ ...prev, decodeFailed: true }))}
            />
          </button>

          <div
            data-pact-image-zoom-pill
            className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-border-strong bg-surface-raised/95 px-1.5 py-1 text-caption opacity-75 shadow-popover transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100"
          >
            <button
              type="button"
              aria-label={t('file.image.zoom_out_aria')}
              className="pact-pressable grid size-6 cursor-pointer place-items-center rounded-full text-secondary hover:bg-surface-muted hover:text-primary"
              onClick={() => stepZoom(-25)}
            >
              −
            </button>
            <button
              type="button"
              title={t('file.image.zoom_toggle_title')}
              className="pact-pressable h-6 cursor-pointer rounded-full px-2 font-mono tabular-nums text-primary hover:bg-surface-muted"
              onClick={toggleFitZoom}
            >
              {zoomLabel}
            </button>
            <button
              type="button"
              aria-label={t('file.image.zoom_in_aria')}
              className="pact-pressable grid size-6 cursor-pointer place-items-center rounded-full text-secondary hover:bg-surface-muted hover:text-primary"
              onClick={() => stepZoom(25)}
            >
              +
            </button>
          </div>
        </div>
      )}

      <LocalImageLightbox
        image={
          lightboxOpen && !currentView.decodeFailed
            ? {
                id: imageKey,
                name: titleName,
                path: displayPath,
                src: imageSrc,
                width: image.width,
                height: image.height,
                mimeType: image.mimeType,
                byteLength: image.byteLength,
              }
            : undefined
        }
        onClose={() => setLightboxOpen(false)}
      />
    </>
  )
}

export function InlineChangesImagePreview({
  sessionId,
  path,
}: {
  sessionId: string
  path: string
}): React.JSX.Element {
  const { t } = useI18n()
  const [attempt, setAttempt] = useState(0)
  const [reconnectGen, setReconnectGen] = useState(0)
  const cacheKey = `changes:${sessionId}:current:${path}`
  const targetKey = `${cacheKey}#${attempt}@${reconnectGen}`
  const cached = readCachedWorkspaceImage(cacheKey)
  const [resultState, setResultState] = useState<
    | {
        key: string
        status: 'ready'
        image: Extract<WorkspaceImageReadOutcome, { ok: true }>
      }
    | { key: string; status: 'reconnecting' }
    | { key: string; status: 'error'; message?: string | undefined }
    | undefined
  >(undefined)
  const resultStatusRef = useRef<'ready' | 'reconnecting' | 'error' | undefined>(undefined)
  useLayoutEffect(() => {
    resultStatusRef.current = resultState?.status
  }, [resultState?.status])

  useEffect(() => {
    return subscribeWorkspaceImageCacheEviction(cacheKey, (reason) => {
      if (reason === 'remote-disconnected') {
        setResultState({ key: targetKey, status: 'reconnecting' })
        return
      }
      setResultState((prev) => (prev?.status === 'ready' ? undefined : prev))
      setAttempt((n) => n + 1)
    })
  }, [cacheKey, targetKey])

  useEffect(() => {
    return subscribeRemoteMediaLifecycle((phase) => {
      if (phase === 'disconnected') {
        setResultState((prev) =>
          prev?.status === 'ready' &&
          (prev.image.connectionBound ||
            prev.image.src.startsWith('pact-media://') ||
            prev.image.src.startsWith('blob:'))
            ? { key: targetKey, status: 'reconnecting' }
            : prev,
        )
        return
      }
      if (readCachedWorkspaceImage(cacheKey)) return
      if (resultStatusRef.current === 'error') return
      setResultState((prev) => (prev?.status === 'error' ? prev : undefined))
      setReconnectGen((n) => n + 1)
    })
  }, [cacheKey, targetKey])

  const hasCached = Boolean(cached)
  const isReconnecting = resultState?.key === targetKey && resultState.status === 'reconnecting'
  const canReadBridge =
    typeof window !== 'undefined' && typeof window.pact?.readProjectImage === 'function'

  useEffect(() => {
    if (!canReadBridge || hasCached || isReconnecting) return undefined
    let active = true
    let releaseSub: (() => void) | undefined
    let unregisterDeferred: (() => void) | undefined

    const startRead = (): void => {
      if (!active) return
      const sub = subscribeSharedProjectImageRead(cacheKey, sessionId, path, false)
      if (sub.status === 'saturated') {
        setResultState({ key: targetKey, status: 'error' })
        return
      }
      if (sub.status === 'deferred') {
        if (!unregisterDeferred) {
          unregisterDeferred = registerDeferredWorkspaceImageWaiter(() => {
            unregisterDeferred = undefined
            if (active) startRead()
          })
        }
        return
      }
      releaseSub = sub.release
      void sub.promise.then(
        (outcome) => {
          if (!active) return undefined
          if (!outcome.ok) {
            setResultState(
              outcome.disconnected
                ? { key: targetKey, status: 'reconnecting' }
                : { key: targetKey, status: 'error', message: outcome.errorMessage },
            )
            return undefined
          }
          setResultState({ key: targetKey, status: 'ready', image: outcome })
          return undefined
        },
        () => {
          if (active) {
            setResultState({ key: targetKey, status: 'error' })
          }
          return undefined
        },
      )
    }

    startRead()
    return () => {
      active = false
      unregisterDeferred?.()
      releaseSub?.()
    }
  }, [cacheKey, canReadBridge, hasCached, isReconnecting, path, sessionId, targetKey])

  const state = !canReadBridge
    ? ({ status: 'error', message: undefined as string | undefined } as const)
    : resultState && resultState.key === targetKey && resultState.status === 'error'
      ? resultState
      : cached
        ? ({ status: 'ready', image: cached } as const)
        : resultState && resultState.key === targetKey && resultState.status === 'ready'
          ? resultState
          : ({ status: 'loading' } as const)

  if (state.status === 'loading') {
    return (
      <div className="grid min-h-0 flex-1 place-items-center text-caption text-tertiary">
        {t('file.image.loading')}
      </div>
    )
  }
  if (state.status === 'error') {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-section" role="alert">
        <div className="w-full max-w-72 text-center">
          <AlertTriangle
            aria-hidden="true"
            className="mx-auto size-5 text-status-warning-foreground"
            strokeWidth={1.75}
          />
          <p className="mt-2 text-caption text-secondary">
            {state.message ?? t('file.image.unavailable')}
          </p>
          <button
            type="button"
            className="pact-pressable mt-3 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border px-3 text-caption font-medium text-primary hover:bg-surface-muted"
            onClick={() => {
              invalidateWorkspaceImageCacheKey(cacheKey)
              setAttempt((value) => value + 1)
            }}
          >
            <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            {t('common.retry')}
          </button>
        </div>
      </div>
    )
  }

  const metaParts: string[] = []
  if (state.image.width && state.image.height) {
    metaParts.push(`${state.image.width} × ${state.image.height}`)
  }
  const inlineMimeLabel = formatMimeShort(state.image.mimeType)
  if (inlineMimeLabel) metaParts.push(inlineMimeLabel)
  if (state.image.byteLength !== undefined) {
    metaParts.push(formatLocalImageBytes(state.image.byteLength))
  }

  return (
    <ScrollArea
      inset="sheet"
      className="min-h-0 flex-1 bg-canvas/40 p-6"
      viewportClassName="flex flex-col items-center justify-center gap-3"
    >
      <img
        src={state.image.src}
        alt={fileNameOf(path)}
        className="block max-h-[68dvh] max-w-full rounded-control object-contain shadow-xs"
        onLoad={() => markWorkspaceImageMediaSettled(cacheKey, state.image.version)}
      />
      <p className="font-mono text-caption text-tertiary">{metaParts.join(' · ')}</p>
    </ScrollArea>
  )
}

/**
 * Interactive headerless image stage for Code Lens: reuses `WorkspaceImageEmbed`'s shared
 * Local (`pact-media://`), Remote Desktop (encrypted stream), and Web (`blob:`) image reader
 * with zoom, drag-to-pan, checkerboard background, fullscreen lightbox, and status metadata.
 */
export function CodeLensImageStage({
  sessionId,
  worktreeId,
  path,
  refreshNonce = 0,
  onMetaChange,
}: {
  readonly sessionId: string
  readonly worktreeId?: string | undefined
  readonly path: string
  readonly refreshNonce?: number | undefined
  readonly onMetaChange?: ((meta: string | undefined) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const [attempt, setAttempt] = useState(0)
  const [reconnectGen, setReconnectGen] = useState(0)
  const cacheKey = `codelens:${sessionId}:${worktreeId ?? 'root'}:${refreshNonce}:${path}`
  const targetKey = `${cacheKey}#${attempt}@${reconnectGen}`
  const cached = readCachedWorkspaceImage(cacheKey)
  const [resultState, setResultState] = useState<
    | {
        key: string
        status: 'ready'
        image: Extract<WorkspaceImageReadOutcome, { ok: true }>
      }
    | { key: string; status: 'reconnecting' }
    | { key: string; status: 'error'; message?: string | undefined }
    | undefined
  >(undefined)
  const resultStatusRef = useRef<'ready' | 'reconnecting' | 'error' | undefined>(undefined)
  const activeResultStatus = resultState?.key === targetKey ? resultState.status : undefined
  useLayoutEffect(() => {
    resultStatusRef.current = activeResultStatus
  }, [activeResultStatus])

  const prevRefreshRef = useRef<{ readonly refreshNonce: number; readonly cacheKey: string }>({
    refreshNonce,
    cacheKey,
  })
  useEffect(() => {
    if (prevRefreshRef.current.refreshNonce !== refreshNonce) {
      invalidateWorkspaceImageCacheKey(prevRefreshRef.current.cacheKey)
    }
    prevRefreshRef.current = { refreshNonce, cacheKey }
  }, [cacheKey, refreshNonce])

  useEffect(() => {
    return subscribeWorkspaceImageCacheEviction(cacheKey, (reason) => {
      if (reason === 'remote-disconnected') {
        setResultState({ key: targetKey, status: 'reconnecting' })
        return
      }
      setResultState((prev) =>
        prev?.key === targetKey && prev.status === 'ready' ? undefined : prev,
      )
      setAttempt((n) => n + 1)
    })
  }, [cacheKey, targetKey])

  useEffect(() => {
    return subscribeRemoteMediaLifecycle((phase) => {
      if (phase === 'disconnected') {
        setResultState((prev) =>
          prev?.key === targetKey &&
          prev.status === 'ready' &&
          (prev.image.connectionBound ||
            prev.image.src.startsWith('pact-media://') ||
            prev.image.src.startsWith('blob:'))
            ? { key: targetKey, status: 'reconnecting' }
            : prev,
        )
        return
      }
      if (readCachedWorkspaceImage(cacheKey)) return
      if (resultStatusRef.current === 'error') return
      setResultState((prev) =>
        prev?.key === targetKey && prev.status === 'error' ? prev : undefined,
      )
      setReconnectGen((n) => n + 1)
    })
  }, [cacheKey, targetKey])

  const hasCached = Boolean(cached)
  const isReconnecting = resultState?.key === targetKey && resultState.status === 'reconnecting'
  const canReadBridge =
    typeof window !== 'undefined' && typeof window.pact?.readProjectImage === 'function'

  useEffect(() => {
    if (!canReadBridge || hasCached || isReconnecting) return undefined
    let active = true
    let releaseSub: (() => void) | undefined
    let unregisterDeferred: (() => void) | undefined

    const startRead = (): void => {
      if (!active) return
      const sub = subscribeSharedProjectImageRead(cacheKey, sessionId, path, false)
      if (sub.status === 'saturated') {
        setResultState({ key: targetKey, status: 'error' })
        return
      }
      if (sub.status === 'deferred') {
        if (!unregisterDeferred) {
          unregisterDeferred = registerDeferredWorkspaceImageWaiter(() => {
            unregisterDeferred = undefined
            if (active) startRead()
          })
        }
        return
      }
      releaseSub = sub.release
      void sub.promise.then(
        (outcome) => {
          if (!active) return undefined
          if (!outcome.ok) {
            setResultState(
              outcome.disconnected
                ? { key: targetKey, status: 'reconnecting' }
                : { key: targetKey, status: 'error', message: outcome.errorMessage },
            )
            return undefined
          }
          setResultState({ key: targetKey, status: 'ready', image: outcome })
          return undefined
        },
        () => {
          if (active) {
            setResultState({ key: targetKey, status: 'error' })
          }
          return undefined
        },
      )
    }

    startRead()
    return () => {
      active = false
      unregisterDeferred?.()
      releaseSub?.()
    }
  }, [cacheKey, canReadBridge, hasCached, isReconnecting, path, sessionId, targetKey])

  const state = !canReadBridge
    ? ({ status: 'error', message: undefined as string | undefined } as const)
    : resultState && resultState.key === targetKey && resultState.status === 'error'
      ? resultState
      : cached
        ? ({ status: 'ready', image: cached } as const)
        : resultState && resultState.key === targetKey && resultState.status === 'ready'
          ? resultState
          : ({ status: 'loading' } as const)

  const imageSrc = state.status === 'ready' ? state.image.src : ''
  const imageKey = `${targetKey}:${imageSrc}`
  const [viewState, setViewState] = useState<{
    key: string
    zoomMode: 'fit' | 'custom'
    zoomPct: number
    panX: number
    panY: number
    decodeFailed: boolean
  }>({
    key: imageKey,
    zoomMode: 'fit',
    zoomPct: 100,
    panX: 0,
    panY: 0,
    decodeFailed: false,
  })
  const [checkerboard, setCheckerboard] = useState(false)
  const [lightboxKey, setLightboxKey] = useState<string | undefined>(undefined)
  const [dragging, setDragging] = useState(false)
  const activeDragRef = useRef<{ key: string; stop: () => void } | null>(null)

  useEffect(() => {
    if (activeDragRef.current && activeDragRef.current.key !== imageKey) {
      activeDragRef.current.stop()
    }
    return () => {
      activeDragRef.current?.stop()
    }
  }, [imageKey])

  const metaParts: string[] = []
  if (state.status === 'ready') {
    if (state.image.width && state.image.height) {
      metaParts.push(`${state.image.width} × ${state.image.height}`)
    }
    const mimeLabel = formatMimeShort(state.image.mimeType)
    if (mimeLabel) metaParts.push(mimeLabel)
    if (state.image.byteLength !== undefined) {
      metaParts.push(formatLocalImageBytes(state.image.byteLength))
    }
  }
  const metaText = metaParts.length > 0 ? metaParts.join(' · ') : undefined

  useEffect(() => {
    onMetaChange?.(metaText)
    return () => onMetaChange?.(undefined)
  }, [metaText, onMetaChange])

  const currentView =
    viewState.key === imageKey
      ? viewState
      : {
          key: imageKey,
          zoomMode: 'fit' as const,
          zoomPct: 100,
          panX: 0,
          panY: 0,
          decodeFailed: false,
        }

  const updateView = (
    updater: (prev: typeof currentView) => Omit<typeof currentView, 'key'>,
  ): void => {
    setViewState((prev) => {
      const base =
        prev.key === imageKey
          ? prev
          : {
              key: imageKey,
              zoomMode: 'fit' as const,
              zoomPct: 100,
              panX: 0,
              panY: 0,
              decodeFailed: false,
            }
      return { key: imageKey, ...updater(base) }
    })
  }

  const scale = currentView.zoomMode === 'fit' ? 1 : currentView.zoomPct / 100
  const zoomLabel =
    currentView.zoomMode === 'fit' ? t('file.image.zoom_fit') : `${currentView.zoomPct}%`

  const stepZoom = (delta: number): void => {
    updateView((prev) => {
      const basePct = prev.zoomMode === 'fit' ? 100 : prev.zoomPct
      const nextPct = Math.max(50, Math.min(400, basePct + delta))
      if (nextPct === 100 && prev.zoomMode === 'custom') {
        return { ...prev, zoomMode: 'fit', zoomPct: 100, panX: 0, panY: 0 }
      }
      return {
        ...prev,
        zoomMode: 'custom',
        zoomPct: nextPct,
        panX: nextPct <= 100 ? 0 : prev.panX,
        panY: nextPct <= 100 ? 0 : prev.panY,
      }
    })
  }

  const toggleFitZoom = (): void => {
    updateView((prev) =>
      prev.zoomMode === 'fit'
        ? { ...prev, zoomMode: 'custom', zoomPct: 150 }
        : { ...prev, zoomMode: 'fit', zoomPct: 100, panX: 0, panY: 0 },
    )
  }

  const handleMouseDown = (event: React.MouseEvent<HTMLElement>): void => {
    if (scale <= 1 || event.button !== 0) return
    event.preventDefault()
    activeDragRef.current?.stop()
    setDragging(true)
    const startX = event.clientX
    const startY = event.clientY
    const originX = currentView.panX
    const originY = currentView.panY
    let cleaned = false
    const onMove = (moveEvent: MouseEvent): void => {
      const nextX = Math.max(-1200, Math.min(1200, originX + (moveEvent.clientX - startX)))
      const nextY = Math.max(-1200, Math.min(1200, originY + (moveEvent.clientY - startY)))
      updateView((prev) => ({ ...prev, panX: nextX, panY: nextY }))
    }
    const stopDrag = (): void => {
      if (cleaned) return
      cleaned = true
      setDragging(false)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', stopDrag)
      window.removeEventListener('blur', stopDrag)
      if (activeDragRef.current?.stop === stopDrag) {
        activeDragRef.current = null
      }
    }
    activeDragRef.current = { key: imageKey, stop: stopDrag }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', stopDrag)
    window.addEventListener('blur', stopDrag)
  }

  const handleWheel = (event: React.WheelEvent<HTMLDivElement>): void => {
    if (!event.ctrlKey && !event.metaKey) return
    event.preventDefault()
    stepZoom(event.deltaY < 0 ? 25 : -25)
  }

  if (state.status === 'loading') {
    return (
      <div
        data-pact-cr-image-loading
        className="grid min-h-0 flex-1 place-items-center text-caption text-tertiary"
      >
        {t('file.image.loading')}
      </div>
    )
  }

  if (state.status === 'error' || currentView.decodeFailed) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-section" role="alert">
        <div className="w-full max-w-72 text-center">
          <AlertTriangle
            aria-hidden="true"
            className="mx-auto size-5 text-status-warning-foreground"
            strokeWidth={1.75}
          />
          <p className="mt-2 text-caption text-secondary">
            {state.status === 'error' && state.message
              ? state.message
              : t('file.image.unavailable')}
          </p>
          <button
            type="button"
            className="pact-pressable mt-3 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border px-3 text-caption font-medium text-primary hover:bg-surface-muted"
            onClick={() => {
              invalidateWorkspaceImageCacheKey(cacheKey)
              setAttempt((value) => value + 1)
            }}
          >
            <RotateCcw aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            {t('common.retry')}
          </button>
        </div>
      </div>
    )
  }

  const titleName = fileNameOf(path)

  return (
    <>
      <div
        data-pact-cr-image-stage
        onWheel={handleWheel}
        className={`group relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-6 select-none ${
          checkerboard ? 'pact-image-checkerboard' : 'bg-canvas/40'
        }`}
      >
        {/* Top-right compact stage controls: checkerboard & fullscreen lightbox */}
        <div className="absolute top-3 right-3 z-10 flex items-center gap-1 rounded-full border border-border-strong bg-surface-raised/90 p-1 shadow-xs backdrop-blur-xs">
          <button
            type="button"
            aria-pressed={checkerboard}
            aria-label={t('code_review.preview.checkerboard')}
            title={t('code_review.preview.checkerboard')}
            data-pact-cr-image-checkerboard
            className={`pact-pressable grid size-7 cursor-pointer place-items-center rounded-full transition-colors ${
              checkerboard
                ? 'bg-accent-soft text-focus'
                : 'text-secondary hover:bg-row-hover hover:text-primary'
            }`}
            onClick={() => setCheckerboard((current) => !current)}
          >
            <Grid2x2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          </button>
          <button
            type="button"
            aria-label={t('file.image.fullscreen_aria')}
            title={t('file.image.fullscreen_title')}
            data-pact-cr-image-lightbox
            className="pact-pressable grid size-7 cursor-pointer place-items-center rounded-full text-secondary transition-colors hover:bg-row-hover hover:text-primary"
            onClick={() => setLightboxKey(imageKey)}
          >
            <Maximize2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
          </button>
        </div>

        <button
          type="button"
          aria-label={titleName}
          onMouseDown={handleMouseDown}
          onDoubleClick={toggleFitZoom}
          onKeyDown={(event) => {
            if (event.key === '+' || event.key === '=') {
              event.preventDefault()
              stepZoom(25)
            } else if (event.key === '-') {
              event.preventDefault()
              stepZoom(-25)
            } else if (event.key === '0') {
              event.preventDefault()
              toggleFitZoom()
            }
          }}
          style={{
            transform: `translate(${currentView.panX}px, ${currentView.panY}px) scale(${scale})`,
            cursor: scale > 1 ? (dragging ? 'grabbing' : 'grab') : 'zoom-in',
          }}
          className={`flex max-h-full max-w-full items-center justify-center border-0 bg-transparent p-0 focus:outline-none ${
            dragging ? '' : 'transition-transform duration-150'
          }`}
        >
          <img
            src={imageSrc}
            alt={titleName}
            draggable={false}
            className="block max-h-[calc(100dvh-13rem)] max-w-full rounded-control object-contain shadow-xs"
            onLoad={() => markWorkspaceImageMediaSettled(cacheKey, state.image.version)}
            onError={() => updateView((prev) => ({ ...prev, decodeFailed: true }))}
          />
        </button>

        {/* Bottom floating zoom pill */}
        <div
          data-pact-image-zoom-pill
          className="absolute bottom-3 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-border-strong bg-surface-raised/95 px-1.5 py-1 text-caption opacity-85 shadow-popover transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100"
        >
          <button
            type="button"
            aria-label={t('file.image.zoom_out_aria')}
            className="pact-pressable grid size-6 cursor-pointer place-items-center rounded-full text-secondary hover:bg-surface-muted hover:text-primary"
            onClick={() => stepZoom(-25)}
          >
            −
          </button>
          <button
            type="button"
            title={t('file.image.zoom_toggle_title')}
            className="pact-pressable h-6 cursor-pointer rounded-full px-2 font-mono tabular-nums text-primary hover:bg-surface-muted"
            onClick={toggleFitZoom}
          >
            {zoomLabel}
          </button>
          <button
            type="button"
            aria-label={t('file.image.zoom_in_aria')}
            className="pact-pressable grid size-6 cursor-pointer place-items-center rounded-full text-secondary hover:bg-surface-muted hover:text-primary"
            onClick={() => stepZoom(25)}
          >
            +
          </button>
        </div>
      </div>

      <LocalImageLightbox
        image={
          lightboxKey === imageKey && !currentView.decodeFailed
            ? {
                id: `${cacheKey}@${state.image.version}`,
                name: titleName,
                path,
                src: imageSrc,
                width: state.image.width,
                height: state.image.height,
                mimeType: state.image.mimeType,
                byteLength: state.image.byteLength,
                ...(state.image.mediaLeaseId ? { mediaLeaseId: state.image.mediaLeaseId } : {}),
                residentBytes:
                  'encodedBytes' in state.image ? state.image.encodedBytes : imageSrc.length,
              }
            : undefined
        }
        onDecodeError={() => {
          invalidateWorkspaceImageCacheKey(cacheKey)
          updateView((prev) => ({ ...prev, decodeFailed: true }))
          setLightboxKey(undefined)
        }}
        onClose={() => setLightboxKey(undefined)}
      />
    </>
  )
}
