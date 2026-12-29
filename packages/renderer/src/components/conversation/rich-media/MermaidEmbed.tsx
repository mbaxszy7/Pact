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

interface CachedMermaidResult {
  readonly dataUrl: string
  readonly title?: string | undefined
}

const MAX_MERMAID_CACHE_ENTRIES = 48
const mermaidCache = new Map<string, CachedMermaidResult>()
let mermaidRenderQueue: Promise<void> = Promise.resolve()
let renderSequence = 0

function touchCachedMermaid(key: string): CachedMermaidResult | undefined {
  const entry = mermaidCache.get(key)
  if (!entry) return undefined
  mermaidCache.delete(key)
  mermaidCache.set(key, entry)
  return entry
}

function setCachedMermaid(key: string, entry: CachedMermaidResult): void {
  if (mermaidCache.has(key)) {
    mermaidCache.delete(key)
  } else if (mermaidCache.size >= MAX_MERMAID_CACHE_ENTRIES) {
    const oldest = mermaidCache.keys().next().value
    if (oldest !== undefined) mermaidCache.delete(oldest)
  }
  mermaidCache.set(key, entry)
}

function enqueueMermaidRender<T>(task: () => Promise<T>): Promise<T> {
  const run = mermaidRenderQueue.then(task, task)
  mermaidRenderQueue = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}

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

  // Pure read-only lookup during render; LRU promotion happens inside useEffect below.
  const cachedForKey = mermaidCache.get(renderKey)
  const localResult = result?.key === renderKey ? result : undefined

  useEffect(() => {
    if (localResult?.status === 'error') return undefined
    if (cachedForKey) {
      touchCachedMermaid(renderKey)
      return undefined
    }

    let active = true
    const diagramId = `pact-mermaid-${baseId}-${++renderSequence}`
    let scratchContainer: HTMLDivElement | undefined

    const cleanupScratch = (): void => {
      scratchContainer?.remove()
      scratchContainer = undefined
      document.getElementById(diagramId)?.remove()
      document.getElementById(`d${diagramId}`)?.remove()
    }

    void enqueueMermaidRender(async () => {
      if (!active) return
      const rechecked = touchCachedMermaid(renderKey)
      if (rechecked) {
        if (active) {
          setResult({
            key: renderKey,
            status: 'ready',
            dataUrl: rechecked.dataUrl,
            title: rechecked.title,
          })
        }
        return
      }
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
        setCachedMermaid(renderKey, {
          dataUrl: sanitized.dataUrl,
          title: sanitized.title,
        })
        setResult({
          key: renderKey,
          status: 'ready',
          dataUrl: sanitized.dataUrl,
          title: sanitized.title,
        })
      } catch {
        // Do not poison mermaidCache on transient chunk/render errors so remount or retry can recover.
        if (active) {
          setResult({ key: renderKey, status: 'error' })
        }
      } finally {
        cleanupScratch()
      }
    })

    return () => {
      active = false
      cleanupScratch()
    }
  }, [baseId, cachedForKey, code, localResult?.status, renderKey, theme])

  // Explicit per-instance error (including <img onError>) takes priority over cached ready entry.
  const activeResult =
    localResult?.status === 'error'
      ? localResult
      : cachedForKey
        ? {
            key: renderKey,
            status: 'ready' as const,
            dataUrl: cachedForKey.dataUrl,
            title: cachedForKey.title,
          }
        : localResult

  if (!activeResult) {
    return (
      <output
        className="flex min-h-44 flex-col items-center justify-center gap-3 p-4"
        aria-busy="true"
      >
        <div className="pact-skeleton-shimmer h-28 w-full max-w-lg rounded-control" />
        <span className="text-caption text-tertiary">{t('nav.loading')}</span>
      </output>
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
        onError={() => {
          mermaidCache.delete(renderKey)
          setResult({ key: renderKey, status: 'error' })
        }}
      />
    </ScrollArea>
  )
}
