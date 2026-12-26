import { ExternalLink, TriangleAlert } from 'lucide-react'
import { useMemo } from 'react'

import { useIsRemoteHost } from '../../app/remote-host-scope'
import { useI18n } from '../../i18n/LocaleProvider'
import {
  countExternalHtmlResources,
  type HtmlSandboxShortcutAction,
} from '../conversation/rich-media/html-sandbox'
import { HtmlSandboxEmbed } from '../conversation/rich-media/HtmlSandboxEmbed'
import { isHtmlFilePayloadWithinBudget } from '../conversation/rich-media/rich-media-types'
import { ScrollArea } from '../ui/ScrollArea'

export type HtmlViewportMode = 'desktop' | 'mobile'

interface ProjectHtmlViewerProps {
  html: string
  title: string
  viewport: HtmlViewportMode
  reloadKey: number
  onOpenInBrowser?: (() => void) | undefined
  onShortcut?: ((action: HtmlSandboxShortcutAction) => void) | undefined
  onNotice?: ((message: string) => void) | undefined
}

export function ProjectHtmlViewer({
  html,
  title,
  viewport,
  reloadKey,
  onOpenInBrowser,
  onShortcut,
  onNotice,
}: ProjectHtmlViewerProps): React.JSX.Element {
  const { t } = useI18n()
  const isRemoteHost = useIsRemoteHost()
  const withinBudget = useMemo(() => isHtmlFilePayloadWithinBudget(html), [html])
  const externalResourceCount = useMemo(
    () => (withinBudget ? countExternalHtmlResources(html) : 0),
    [html, withinBudget],
  )

  if (!withinBudget) {
    return (
      <div className="flex min-h-0 flex-1 items-center justify-center p-6">
        <div className="max-w-sm text-center">
          <p className="text-body font-medium text-primary">{t('message.preview.too_large')}</p>
        </div>
      </div>
    )
  }

  const isMobile = viewport === 'mobile'

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden" data-pact-html-viewer>
      {externalResourceCount > 0 ? (
        <div
          data-pact-html-cdn-notice
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-status-warning-muted px-3 py-1.5 text-caption text-status-warning-foreground"
        >
          <span className="flex min-w-0 items-center gap-1.5">
            <TriangleAlert aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.75} />
            <span className="truncate">
              {t('file.preview.cdn_blocked_notice', { count: externalResourceCount })}
              {isRemoteHost ? ` ${t('file.preview.remote_offline_suffix')}` : ''}
            </span>
          </span>
          {!isRemoteHost && onOpenInBrowser ? (
            <button
              type="button"
              data-pact-html-cdn-open-browser
              className="inline-flex shrink-0 cursor-pointer items-center gap-1 font-medium underline underline-offset-2 hover:opacity-80"
              onClick={onOpenInBrowser}
            >
              <span>{t('file.preview.open_in_browser_full')}</span>
              <ExternalLink aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
      ) : null}

      {/* Keep HtmlSandboxEmbed at a stable tree position so desktop/mobile toggles resize without remounting the iframe. */}
      <ScrollArea
        enabled={isMobile}
        inset="sheet"
        data-pact-html-mobile-stage={isMobile ? '' : undefined}
        className={isMobile ? 'min-h-0 flex-1 bg-canvas p-4' : 'flex min-h-0 flex-1'}
        viewportClassName={
          isMobile ? 'flex items-start justify-center' : 'flex min-h-0 flex-1 flex-col'
        }
      >
        <div
          className={
            isMobile
              ? 'flex h-full min-h-[540px] w-[390px] max-w-full shrink-0 flex-col rounded-[26px] border border-border-strong bg-slate-900 p-2 shadow-popover dark:bg-slate-950'
              : 'flex min-h-0 flex-1 flex-col overflow-hidden'
          }
        >
          {isMobile ? (
            <div className="mx-auto mb-2 h-1.5 w-20 shrink-0 rounded-full bg-white/25" />
          ) : null}
          <div
            key="html-sandbox-frame"
            className={
              isMobile
                ? 'min-h-0 flex-1 overflow-hidden rounded-[18px] border border-border bg-surface'
                : 'flex min-h-0 flex-1 flex-col overflow-hidden'
            }
          >
            <HtmlSandboxEmbed
              html={html}
              title={title}
              fullHeight
              reloadKey={reloadKey}
              onShortcut={onShortcut}
              onExternalLinkBlocked={() => onNotice?.(t('file.preview.external_link_blocked'))}
            />
          </div>
        </div>
      </ScrollArea>
    </div>
  )
}
