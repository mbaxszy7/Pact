import { Check, Copy, Maximize2, WrapText } from 'lucide-react'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import type { HtmlSandboxShortcutAction } from './html-sandbox'

import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'
import { ChartEmbed } from './ChartEmbed'
import { HtmlSandboxEmbed } from './HtmlSandboxEmbed'
import { MermaidEmbed } from './MermaidEmbed'
import {
  isRichPayloadWithinBudget,
  readCurrentDocumentTheme,
  useRichPreviewContext,
  type RichPreviewKind,
} from './rich-media-types'
import { sanitizeSvgDocument } from './svg-sanitizer'

interface RichBlockFrameProps {
  kind: RichPreviewKind
  code: string
  languageLabel?: string | undefined
  defaultView?: 'preview' | 'code' | undefined
  streaming?: boolean | undefined
  fullHeight?: boolean | undefined
  title?: string | undefined
  sourcePath?: string | undefined
  codeChildren?: ReactNode | undefined
  onSandboxShortcut?: ((action: HtmlSandboxShortcutAction) => void) | undefined
}

export function RichBlockFrame({
  kind,
  code,
  languageLabel,
  defaultView = 'preview',
  streaming = false,
  fullHeight = false,
  title,
  sourcePath,
  codeChildren,
  onSandboxShortcut,
}: RichBlockFrameProps): React.JSX.Element {
  const { t } = useI18n()
  const { onExpandPreview } = useRichPreviewContext()
  const withinBudget = isRichPayloadWithinBudget(code)
  const canPreview = withinBudget && !streaming
  const [view, setView] = useState<'preview' | 'code'>(defaultView)
  const [wrapCode, setWrapCode] = useState(true)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return undefined
    const timer = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(timer)
  }, [copied])

  const effectiveView = canPreview ? view : 'code'

  const kindLabel =
    title ??
    (kind === 'html'
      ? t('message.preview.kind_html')
      : kind === 'mermaid'
        ? t('message.preview.kind_mermaid')
        : kind === 'chart'
          ? t('message.preview.kind_chart')
          : t('message.preview.kind_svg'))

  const handleCopy = (): void => {
    if (typeof navigator === 'undefined' || !navigator.clipboard) return
    void navigator.clipboard.writeText(code).then(
      () => setCopied(true),
      () => undefined,
    )
  }

  return (
    <div
      className={
        fullHeight
          ? 'flex h-full min-h-0 flex-col overflow-hidden bg-surface'
          : 'my-3 overflow-hidden rounded-card border border-border-strong bg-surface'
      }
      data-pact-rich-block={kind}
    >
      <div className="flex h-8 shrink-0 items-center justify-between gap-2 border-b border-border bg-surface-muted/70 px-2.5 text-caption">
        <div className="flex min-w-0 items-center gap-2">
          {!fullHeight ? (
            <span className="truncate font-medium text-primary">{kindLabel}</span>
          ) : null}
          {languageLabel ? (
            <span className="shrink-0 font-mono text-[11px] text-tertiary">{languageLabel}</span>
          ) : fullHeight ? (
            <span className="shrink-0 font-mono text-[11px] text-tertiary">{kind}</span>
          ) : null}
          {!withinBudget ? (
            <span className="truncate text-[11px] text-status-warning-foreground">
              {t('message.preview.too_large')}
            </span>
          ) : streaming ? (
            <span className="truncate text-[11px] text-tertiary">
              {t('message.preview.streaming')}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {canPreview ? (
            <div className="inline-flex rounded-md bg-surface-muted p-0.5 ring-1 ring-inset ring-border">
              <button
                type="button"
                aria-pressed={effectiveView === 'preview'}
                className={`h-5 rounded px-2 text-[11.5px] font-medium transition-colors ${
                  effectiveView === 'preview'
                    ? 'bg-surface-raised text-primary shadow-xs'
                    : 'text-secondary hover:text-primary'
                }`}
                onClick={() => setView('preview')}
              >
                {t('message.preview.tab_preview')}
              </button>
              <button
                type="button"
                aria-pressed={effectiveView === 'code'}
                className={`h-5 rounded px-2 text-[11.5px] font-medium transition-colors ${
                  effectiveView === 'code'
                    ? 'bg-surface-raised text-primary shadow-xs'
                    : 'text-secondary hover:text-primary'
                }`}
                onClick={() => setView('code')}
              >
                {t('message.preview.tab_code')}
              </button>
            </div>
          ) : null}
          {effectiveView === 'code' ? (
            <button
              type="button"
              aria-pressed={wrapCode}
              className={`grid size-6 cursor-pointer place-items-center rounded-md transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
                wrapCode
                  ? 'bg-accent-soft text-focus hover:bg-accent-soft/85'
                  : 'text-secondary hover:bg-row-hover hover:text-primary'
              }`}
              aria-label={
                wrapCode ? t('message.preview.unwrap_code') : t('message.preview.wrap_code')
              }
              title={wrapCode ? t('message.preview.unwrap_code') : t('message.preview.wrap_code')}
              onClick={() => setWrapCode((current) => !current)}
            >
              <WrapText aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            </button>
          ) : null}
          <button
            type="button"
            className="grid size-6 place-items-center rounded-md text-secondary transition-colors hover:bg-row-hover hover:text-primary"
            aria-label={copied ? t('message.preview.copied_code') : t('message.preview.copy_code')}
            title={copied ? t('message.preview.copied_code') : t('message.preview.copy_code')}
            onClick={handleCopy}
          >
            {copied ? (
              <Check
                aria-hidden="true"
                className="size-3.5 text-status-ready-foreground"
                strokeWidth={2}
              />
            ) : (
              <Copy aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            )}
          </button>
          {!fullHeight && canPreview && onExpandPreview ? (
            <button
              type="button"
              className="grid size-6 place-items-center rounded-md text-secondary transition-colors hover:bg-row-hover hover:text-primary"
              aria-label={t('message.preview.expand_aria')}
              title={t('message.preview.expand_title')}
              onClick={() => onExpandPreview({ kind, code, title: kindLabel, sourcePath })}
            >
              <Maximize2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            </button>
          ) : null}
        </div>
      </div>

      {effectiveView === 'preview' ? (
        fullHeight ? (
          <ScrollArea inset="sheet" className="min-h-0 flex-1">
            {codeChildren ? (
              <div className="sr-only" aria-hidden="true">
                {codeChildren}
              </div>
            ) : null}
            {kind === 'html' ? (
              <HtmlSandboxEmbed
                html={code}
                title={kindLabel}
                fullHeight={fullHeight}
                onShortcut={onSandboxShortcut}
              />
            ) : kind === 'mermaid' ? (
              <MermaidEmbed code={code} title={kindLabel} onShowCode={() => setView('code')} />
            ) : kind === 'chart' ? (
              <ChartEmbed code={code} onShowCode={() => setView('code')} />
            ) : (
              <SanitizedSvgEmbed svg={code} title={kindLabel} onShowCode={() => setView('code')} />
            )}
          </ScrollArea>
        ) : (
          <div>
            {codeChildren ? (
              <div className="sr-only" aria-hidden="true">
                {codeChildren}
              </div>
            ) : null}
            {kind === 'html' ? (
              <HtmlSandboxEmbed
                html={code}
                title={kindLabel}
                fullHeight={fullHeight}
                onShortcut={onSandboxShortcut}
              />
            ) : kind === 'mermaid' ? (
              <MermaidEmbed code={code} title={kindLabel} onShowCode={() => setView('code')} />
            ) : kind === 'chart' ? (
              <ChartEmbed code={code} onShowCode={() => setView('code')} />
            ) : (
              <SanitizedSvgEmbed svg={code} title={kindLabel} onShowCode={() => setView('code')} />
            )}
          </div>
        )
      ) : (
        <ScrollArea
          as="pre"
          inset={fullHeight ? 'sheet' : 'compact'}
          autoHide={wrapCode ? 'scroll' : 'leave'}
          className={`bg-code-block-surface p-3 ${fullHeight ? 'min-h-0 flex-1' : 'max-h-[28rem]'}`}
          viewportClassName={`m-0 font-mono text-code leading-relaxed text-code-foreground [&>code]:box-decoration-slice [&>code]:rounded-none [&>code]:border-0 [&>code]:bg-transparent [&>code]:p-0 [&>code]:text-[1em] [&>code]:text-inherit [&>code]:ring-0 ${
            wrapCode
              ? 'whitespace-pre-wrap [overflow-wrap:anywhere] [&>code]:whitespace-pre-wrap [&>code]:[overflow-wrap:anywhere]'
              : 'whitespace-pre [&>code]:whitespace-pre [&>code]:[overflow-wrap:normal]'
          }`}
        >
          {codeChildren ?? <code>{code}</code>}
        </ScrollArea>
      )}
    </div>
  )
}

function SanitizedSvgEmbed({
  svg,
  title,
  onShowCode,
}: {
  svg: string
  title: string
  onShowCode: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [theme, setTheme] = useState<'light' | 'dark'>(() => readCurrentDocumentTheme())
  const renderKey = `${theme}\0${svg}`
  const [failedKey, setFailedKey] = useState<string | undefined>()

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setTheme(readCurrentDocumentTheme())
    })
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    return () => observer.disconnect()
  }, [])

  const documentResult = useMemo(() => sanitizeSvgDocument(svg, { theme }), [svg, theme])
  if (!documentResult || failedKey === renderKey) {
    return (
      <div className="flex items-center justify-between gap-2 px-3 py-3 text-caption text-secondary">
        <span>{t('message.preview.render_error')}</span>
        <button
          type="button"
          className="rounded-control border border-border px-2 py-1 text-caption font-medium text-primary hover:bg-surface-muted"
          onClick={onShowCode}
        >
          {t('message.preview.tab_code')}
        </button>
      </div>
    )
  }
  return (
    <ScrollArea inset="compact" className="p-3.5" data-pact-svg-embed>
      <img
        src={documentResult.dataUrl}
        alt={documentResult.title ?? title}
        className="mx-auto block h-auto max-w-full"
        draggable={false}
        onError={() => setFailedKey(renderKey)}
      />
    </ScrollArea>
  )
}
