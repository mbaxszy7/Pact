import { useEffect, useId, useState } from 'react'

import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'
import { readCurrentDocumentTheme } from './rich-media-types'
import { sanitizeSvgDocument } from './svg-sanitizer'

interface MermaidEmbedProps {
  code: string
  title?: string | undefined
  onShowCode?: (() => void) | undefined
}

let renderSequence = 0

export function MermaidEmbed({ code, title, onShowCode }: MermaidEmbedProps): React.JSX.Element {
  const { t } = useI18n()
  const baseId = useId().replace(/[^a-zA-Z0-9]/gu, '')
  const [theme, setTheme] = useState<'light' | 'dark'>(() => readCurrentDocumentTheme())
  const renderKey = `${theme}\0${code}`
  const [result, setResult] = useState<
    | { key: string; status: 'ready'; dataUrl: string; title?: string | undefined }
    | { key: string; status: 'error' }
    | undefined
  >()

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

  useEffect(() => {
    let active = true
    const diagramId = `pact-mermaid-${baseId}-${++renderSequence}`
    let scratchContainer: HTMLDivElement | undefined

    const cleanupScratch = (): void => {
      scratchContainer?.remove()
      scratchContainer = undefined
      document.getElementById(diagramId)?.remove()
      document.getElementById(`d${diagramId}`)?.remove()
    }

    void (async () => {
      try {
        const mermaidModule = await import('mermaid')
        if (!active) return
        const mermaid = mermaidModule.default
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          suppressErrorRendering: true,
          theme: theme === 'dark' ? 'dark' : 'default',
          htmlLabels: false,
          flowchart: { htmlLabels: false },
          fontFamily: 'Inter, -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
        })
        scratchContainer = document.createElement('div')
        scratchContainer.setAttribute('aria-hidden', 'true')
        scratchContainer.style.cssText =
          'position:fixed;left:-99999px;top:-99999px;visibility:hidden;pointer-events:none;'
        document.body.append(scratchContainer)
        const { svg } = await mermaid.render(diagramId, code, scratchContainer)
        if (!active) return
        const sanitized = sanitizeSvgDocument(svg, { allowScopedStyleForId: diagramId, theme })
        if (!sanitized) {
          setResult({ key: renderKey, status: 'error' })
          return
        }
        setResult({
          key: renderKey,
          status: 'ready',
          dataUrl: sanitized.dataUrl,
          title: sanitized.title,
        })
      } catch {
        if (active) setResult({ key: renderKey, status: 'error' })
      } finally {
        cleanupScratch()
      }
    })()

    return () => {
      active = false
      cleanupScratch()
    }
  }, [baseId, code, renderKey, theme])

  const activeResult = result?.key === renderKey ? result : undefined

  if (!activeResult) {
    return (
      <div className="flex h-28 items-center justify-center p-4 text-caption text-tertiary">
        {t('nav.loading')}
      </div>
    )
  }

  if (activeResult.status === 'error') {
    return (
      <div className="flex items-center justify-between gap-2 px-3 py-3 text-caption text-secondary">
        <span>{t('message.preview.render_error')}</span>
        {onShowCode ? (
          <button
            type="button"
            className="rounded-control border border-border px-2 py-1 text-caption font-medium text-primary hover:bg-surface-muted"
            onClick={onShowCode}
          >
            {t('message.preview.tab_code')}
          </button>
        ) : null}
      </div>
    )
  }

  return (
    <ScrollArea inset="compact" className="p-3.5" data-pact-mermaid-embed>
      <img
        src={activeResult.dataUrl}
        alt={activeResult.title ?? title ?? t('message.preview.kind_mermaid')}
        className="mx-auto block h-auto max-w-full"
        draggable={false}
        onError={() => setResult({ key: renderKey, status: 'error' })}
      />
    </ScrollArea>
  )
}
