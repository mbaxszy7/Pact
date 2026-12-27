import { Check, Copy, FolderOpen } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'

import { formatLocalImageBytes, type ProjectFile } from '@pact/contracts'

import { useIsRemoteHost } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import { revealLabelForPlatform } from './ProjectImageViewer'

const COPIED_FEEDBACK_MS = 1_600

function extensionBadge(extension: string): string {
  const cleaned = extension.replace(/^\./u, '').trim().toUpperCase()
  return cleaned ? cleaned.slice(0, 6) : 'BIN'
}

interface ProjectBinaryFallbackProps {
  file: ProjectFile
  platform?: string | undefined
  onCopyPath: () => Promise<boolean> | boolean | void
  onRevealFile?: (() => void) | undefined
}

export function ProjectBinaryFallback({
  file,
  platform,
  onCopyPath,
  onRevealFile,
}: ProjectBinaryFallbackProps): React.JSX.Element {
  const { t } = useI18n()
  const isRemoteHost = useIsRemoteHost()
  const [copiedPath, setCopiedPath] = useState(false)
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(
    () => () => {
      if (copiedTimerRef.current !== undefined) {
        clearTimeout(copiedTimerRef.current)
        copiedTimerRef.current = undefined
      }
    },
    [],
  )

  const handleCopyClick = async (): Promise<void> => {
    const result = await onCopyPath()
    if (result === false) return
    setCopiedPath(true)
    if (copiedTimerRef.current !== undefined) clearTimeout(copiedTimerRef.current)
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = undefined
      setCopiedPath(false)
    }, COPIED_FEEDBACK_MS)
  }

  const binary = file.binaryFallback
  const badge = extensionBadge(binary?.extension ?? '')
  const sizeLabel = binary ? formatLocalImageBytes(binary.byteLength) : undefined
  const metaParts = [badge, sizeLabel, file.relativePath.replaceAll('\\', '/')].filter(Boolean)

  return (
    <div
      className="flex min-h-0 flex-1 items-center justify-center bg-surface p-6"
      data-pact-binary-fallback
    >
      <div className="w-full max-w-xs space-y-3 text-center">
        <div className="mx-auto grid size-11 place-items-center rounded-2xl bg-status-warning-muted font-mono text-caption font-semibold text-status-warning-foreground">
          {badge}
        </div>
        <div>
          <h3 className="text-body font-semibold text-primary">{t('file.preview.binary_title')}</h3>
          <p className="mt-1 text-caption leading-relaxed text-secondary">
            {t('file.preview.binary_desc')}
          </p>
          <p
            className="mt-2 truncate font-mono text-[11px] text-tertiary"
            title={metaParts.join(' · ')}
          >
            {metaParts.join(' · ')}
          </p>
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
          {!isRemoteHost && onRevealFile ? (
            <button
              type="button"
              data-pact-binary-reveal
              className="pact-pressable inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse"
              onClick={onRevealFile}
            >
              <FolderOpen aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span>{revealLabelForPlatform(platform, t)}</span>
            </button>
          ) : null}
          <button
            type="button"
            data-pact-binary-copy
            data-pact-copied={copiedPath ? 'true' : undefined}
            className={`pact-pressable inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border bg-surface-raised px-3 text-caption font-medium hover:bg-surface-muted ${
              copiedPath ? 'text-status-ready-foreground' : 'text-primary'
            }`}
            onClick={() => void handleCopyClick()}
          >
            {copiedPath ? (
              <Check aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={2} />
            ) : (
              <Copy aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
            )}
            <span>{copiedPath ? t('file.image.copied_path') : t('file.image.copy_path')}</span>
          </button>
        </div>
      </div>
    </div>
  )
}
