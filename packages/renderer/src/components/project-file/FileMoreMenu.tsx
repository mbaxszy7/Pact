import {
  Check,
  Copy,
  ExternalLink,
  FolderOpen,
  Grid2x2,
  MoreHorizontal,
  RotateCw,
} from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { useIsRemoteHost } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { revealLabelForPlatform } from './ProjectImageViewer'

export interface FileMoreMenuProps {
  copyPath: string
  metaLine?: string | undefined
  platform?: string | undefined
  canOpenInBrowser?: boolean | undefined
  onOpenInBrowser?: (() => void) | undefined
  canRevealFile?: boolean | undefined
  onRevealFile?: (() => void) | undefined
  showCheckerboardOption?: boolean | undefined
  checkerboard?: boolean | undefined
  onToggleCheckerboard?: (() => void) | undefined
  onReload?: (() => void) | undefined
  onNotice?: ((message: string) => void) | undefined
}

export function FileMoreMenu({
  copyPath,
  metaLine,
  platform,
  canOpenInBrowser = false,
  onOpenInBrowser,
  canRevealFile = false,
  onRevealFile,
  showCheckerboardOption = false,
  checkerboard = false,
  onToggleCheckerboard,
  onReload,
  onNotice,
}: FileMoreMenuProps): React.JSX.Element {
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
      await navigator.clipboard.writeText(copyPath)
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

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        data-pact-file-more-trigger
        data-pact-copied={copiedPath ? 'true' : undefined}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={copiedPath ? t('file.image.copied_path') : t('file.preview.more_aria')}
        title={copiedPath ? t('file.image.copied_path') : t('file.preview.more_title')}
        className={`pact-pressable grid size-7 cursor-pointer place-items-center rounded-control hover:bg-surface-muted hover:text-primary ${
          copiedPath
            ? 'text-status-ready-foreground'
            : open
              ? 'bg-surface-muted text-primary'
              : 'text-secondary'
        }`}
        onClick={() => setOpen((current) => !current)}
      >
        {copiedPath ? (
          <Check aria-hidden="true" className="size-3.5" strokeWidth={2} />
        ) : (
          <MoreHorizontal aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
        )}
      </button>

      {open ? (
        <div
          role="menu"
          data-pact-file-more-menu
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

          {!isRemoteHost && canOpenInBrowser && onOpenInBrowser ? (
            <button
              type="button"
              role="menuitem"
              data-pact-file-more-open-browser
              className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-primary transition-colors hover:bg-surface-muted"
              onClick={() => {
                setOpen(false)
                onOpenInBrowser()
              }}
            >
              <ExternalLink
                aria-hidden="true"
                className="size-3.5 shrink-0 text-secondary"
                strokeWidth={1.75}
              />
              <span>{t('file.preview.open_in_browser')}</span>
            </button>
          ) : null}

          {!isRemoteHost && canRevealFile && onRevealFile ? (
            <button
              type="button"
              role="menuitem"
              data-pact-file-more-reveal
              className="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-primary transition-colors hover:bg-surface-muted"
              onClick={() => {
                setOpen(false)
                onRevealFile()
              }}
            >
              <FolderOpen
                aria-hidden="true"
                className="size-3.5 shrink-0 text-secondary"
                strokeWidth={1.75}
              />
              <span>{revealLabelForPlatform(platform, t)}</span>
            </button>
          ) : null}

          {showCheckerboardOption && onToggleCheckerboard ? (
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

          {onReload ? (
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
              <span>{t('file.preview.reload_title')}</span>
            </button>
          ) : null}

          {metaLine ? (
            <div
              data-pact-file-meta-footer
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
