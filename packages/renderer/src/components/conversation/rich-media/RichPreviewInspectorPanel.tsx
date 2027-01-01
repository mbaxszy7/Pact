import type { ReactNode } from 'react'

import { ChevronLeft, Maximize2, Minimize2, Sparkles, X } from 'lucide-react'

import type { RichPreviewPayload } from './rich-media-types'

import { useI18n } from '../../../i18n/LocaleProvider'
import { RichBlockFrame } from './RichBlockFrame'

interface RichPreviewInspectorPanelProps {
  payload: RichPreviewPayload
  expanded: boolean
  tabStrip?: ReactNode | undefined
  onExpandedChange: (expanded: boolean) => void
  onClose: () => void
  onCloseTab?: (() => void) | undefined
  onBackToSideChat?: (() => void) | undefined
}

function hashPayloadKey(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

const payloadKeyCache = new WeakMap<RichPreviewPayload, string>()

export function richPreviewPayloadKey(payload: RichPreviewPayload): string {
  const cached = payloadKeyCache.get(payload)
  if (cached !== undefined) return cached
  const computed = `${payload.kind}:${payload.title ?? ''}:${payload.sourcePath ?? ''}:${payload.code.length}:${hashPayloadKey(payload.code)}`
  payloadKeyCache.set(payload, computed)
  return computed
}

export function RichPreviewInspectorPanel({
  payload,
  expanded,
  tabStrip,
  onExpandedChange,
  onClose,
  onCloseTab,
  onBackToSideChat,
}: RichPreviewInspectorPanelProps): React.JSX.Element {
  const { t } = useI18n()
  const title =
    payload.title ??
    (payload.kind === 'html'
      ? t('message.preview.kind_html')
      : payload.kind === 'mermaid'
        ? t('message.preview.kind_mermaid')
        : payload.kind === 'chart'
          ? t('message.preview.kind_chart')
          : t('message.preview.kind_svg'))

  return (
    <section
      className="flex h-full min-h-0 flex-col bg-surface"
      aria-labelledby="rich-preview-inspector-title"
      data-pact-rich-preview-panel={payload.kind}
    >
      {onBackToSideChat ? (
        <div className="flex h-10 shrink-0 items-center border-b border-border px-3">
          <button
            type="button"
            className="pact-pressable inline-flex h-7 cursor-pointer items-center gap-1 rounded-control px-2 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
            onClick={onBackToSideChat}
          >
            <ChevronLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
            {t('file.back_to_side_chat')}
          </button>
        </div>
      ) : null}
      {tabStrip}
      <header className="flex shrink-0 items-center justify-between gap-group border-b border-border px-panel py-group">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="grid size-7 shrink-0 place-items-center rounded-lg bg-status-info-muted text-status-info-foreground">
            <Sparkles aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </span>
          <div className="min-w-0">
            <h2
              id="rich-preview-inspector-title"
              className="truncate text-body font-medium text-primary"
            >
              {title}
            </h2>
            {payload.sourcePath ? (
              <p
                className="truncate font-mono text-caption text-tertiary"
                title={payload.sourcePath}
              >
                {payload.sourcePath}
              </p>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button
            className="pact-pressable grid size-8 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
            type="button"
            aria-label={expanded ? t('file.preview.restore_aria') : t('file.preview.expand_aria')}
            title={expanded ? t('file.preview.restore_title') : t('file.preview.expand_title')}
            onClick={() => onExpandedChange(!expanded)}
          >
            {expanded ? (
              <Minimize2 aria-hidden="true" className="size-4" strokeWidth={1.75} />
            ) : (
              <Maximize2 aria-hidden="true" className="size-4" strokeWidth={1.75} />
            )}
          </button>
          <button
            className="pact-pressable grid size-8 cursor-pointer place-items-center rounded-control text-secondary hover:bg-surface-muted hover:text-primary"
            type="button"
            aria-label={t('message.preview.close_aria')}
            title={t('message.preview.close_aria')}
            onClick={onClose}
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </button>
        </div>
      </header>
      <div className="min-h-0 flex-1 overflow-hidden">
        <RichBlockFrame
          key={richPreviewPayloadKey(payload)}
          kind={payload.kind}
          code={payload.code}
          title={title}
          sourcePath={payload.sourcePath}
          defaultView="preview"
          fullHeight
          onSandboxShortcut={(action) => {
            if (action === 'escape') onClose()
            else if (action === 'close-preview') (onCloseTab ?? onClose)()
            else if (action === 'toggle-expand') onExpandedChange(!expanded)
          }}
        />
      </div>
    </section>
  )
}
