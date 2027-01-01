import { useCallback, useEffect, useId, useRef, useState } from 'react'

import { isWebClientEnvironment } from '../../../app/client-environment'
import { resolvePrimaryBindingChord } from '../../../app/keybindings/engine'
import { useKeybindingsSettings } from '../../../app/keybindings/KeybindingsProvider'
import { useI18n } from '../../../i18n/LocaleProvider'
import {
  HTML_SANDBOX_DEFAULT_HEIGHT,
  parseEmbedHeightMessage,
  parseSandboxExternalLinkMessage,
  parseSandboxShortcutMessage,
  resolveHtmlSandboxFrameUrl,
  type HtmlSandboxShortcutAction,
} from './html-sandbox'
import {
  acquireHtmlIframeSlot,
  releaseHtmlIframeSlot,
  setHtmlIframeSlotVisibility,
} from './iframe-viewport-pool'
import { readCurrentDocumentTheme } from './rich-media-types'

interface HtmlSandboxEmbedProps {
  html: string
  title?: string | undefined
  fullHeight?: boolean | undefined
  reloadKey?: number | undefined
  onShortcut?: ((action: HtmlSandboxShortcutAction) => void) | undefined
  onExternalLinkBlocked?: ((href: string) => void) | undefined
}

export function HtmlSandboxEmbed({
  html,
  title,
  fullHeight = false,
  reloadKey = 0,
  onShortcut,
  onExternalLinkBlocked,
}: HtmlSandboxEmbedProps): React.JSX.Element {
  const { t } = useI18n()
  const { settings: keybindingsSettings, platform: keybindingPlatform } = useKeybindingsSettings()
  const toggleExpandChord = resolvePrimaryBindingChord(
    'preview.toggleHtmlExpand',
    keybindingsSettings,
    keybindingPlatform,
  )
  const closePreviewChord = resolvePrimaryBindingChord(
    'preview.closeTab',
    keybindingsSettings,
    keybindingPlatform,
  )
  const shortcutsActive = Boolean(onShortcut)
  const effectiveToggleExpandChord = shortcutsActive ? toggleExpandChord : null
  const effectiveClosePreviewChord = shortcutsActive ? closePreviewChord : null
  const slotId = useId()
  const [nonceToken] = useState<string>(() =>
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replaceAll('-', '')
      : `tok${Math.random().toString(36).slice(2)}00000000`,
  )
  const containerRef = useRef<HTMLDivElement>(null)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  const deliveredIframeRef = useRef<HTMLIFrameElement | null>(null)
  const [height, setHeight] = useState(HTML_SANDBOX_DEFAULT_HEIGHT)
  const [poolMounted, setPoolMounted] = useState(false)
  const mounted = fullHeight || poolMounted
  const frameUrl = resolveHtmlSandboxFrameUrl(isWebClientEnvironment())

  // Enforce max 4 active inline HTML iframes per viewport using IntersectionObserver + LRU pool.
  useEffect(() => {
    if (fullHeight) return undefined
    const element = containerRef.current
    if (!element) return undefined

    const onEvict = (): void => setPoolMounted(false)
    const onGrant = (): void => setPoolMounted(true)

    const handleVisibility = (visible: boolean): void => {
      if (visible) {
        const granted = acquireHtmlIframeSlot(slotId, true, onEvict, onGrant)
        if (granted) setPoolMounted(true)
      } else {
        setHtmlIframeSlotVisibility(slotId, false)
      }
    }

    if (typeof IntersectionObserver !== 'function') {
      const granted = acquireHtmlIframeSlot(slotId, true, onEvict, onGrant)
      const timer = window.setTimeout(() => {
        if (granted) setPoolMounted(true)
      }, 0)
      return () => {
        window.clearTimeout(timer)
        releaseHtmlIframeSlot(slotId)
      }
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1)
        if (!entry) return
        handleVisibility(entry.isIntersecting)
      },
      { rootMargin: '120px 0px' },
    )
    observer.observe(element)
    return () => {
      observer.disconnect()
      releaseHtmlIframeSlot(slotId)
    }
  }, [fullHeight, slotId])

  // Synchronize light/dark theme changes unidirectionally to the sandboxed iframe.
  useEffect(() => {
    if (!mounted) return undefined
    const sendTheme = (): void => {
      const target = iframeRef.current?.contentWindow
      if (!target) return
      target.postMessage({ type: 'pact-theme', theme: readCurrentDocumentTheme() }, '*')
    }
    const observer = new MutationObserver(sendTheme)
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme'],
    })
    return () => observer.disconnect()
  }, [mounted])

  // Deliver untrusted raw HTML strictly into the opaque-origin sandbox frame, where DOMParser
  // sanitization runs isolated from the parent renderer.
  const deliverHtmlOnce = useCallback((): void => {
    const frame = iframeRef.current
    const target = frame?.contentWindow
    if (!frame || !target || deliveredIframeRef.current === frame) return
    deliveredIframeRef.current = frame
    const theme = readCurrentDocumentTheme()
    target.postMessage(
      {
        type: 'pact-render',
        rawHtml: html,
        theme,
        token: nonceToken,
        fullHeight,
      },
      '*',
    )
    target.postMessage({ type: 'pact-theme', theme }, '*')
    target.postMessage(
      {
        type: 'pact-shortcuts',
        platform: keybindingPlatform,
        toggleExpand: effectiveToggleExpandChord,
        closePreview: effectiveClosePreviewChord,
      },
      '*',
    )
  }, [
    effectiveClosePreviewChord,
    effectiveToggleExpandChord,
    fullHeight,
    html,
    keybindingPlatform,
    nonceToken,
  ])

  useEffect(() => {
    if (!mounted) return
    const target = iframeRef.current?.contentWindow
    if (!target || deliveredIframeRef.current !== iframeRef.current) return
    target.postMessage(
      {
        type: 'pact-shortcuts',
        platform: keybindingPlatform,
        toggleExpand: effectiveToggleExpandChord,
        closePreview: effectiveClosePreviewChord,
      },
      '*',
    )
  }, [effectiveClosePreviewChord, effectiveToggleExpandChord, keybindingPlatform, mounted])

  // Lightweight ready probe on iframe load in case the initial bootstrap ready raced listener attach.
  const probeSandboxReady = useCallback((): void => {
    const frame = iframeRef.current
    if (!frame || deliveredIframeRef.current === frame) return
    frame.contentWindow?.postMessage({ type: 'pact-sandbox-ping' }, '*')
  }, [])

  const onShortcutRef = useRef(onShortcut)
  const onExternalLinkBlockedRef = useRef(onExternalLinkBlocked)
  useEffect(() => {
    onShortcutRef.current = onShortcut
    onExternalLinkBlockedRef.current = onExternalLinkBlocked
  }, [onShortcut, onExternalLinkBlocked])

  // Deliver payload on sandbox-ready handshake and validate bridge messages strictly by source + nonce.
  useEffect(() => {
    if (!mounted) {
      deliveredIframeRef.current = null
      return undefined
    }
    const onMessage = (event: MessageEvent): void => {
      const expectedWindow = iframeRef.current?.contentWindow ?? null
      if (!expectedWindow || event.source !== expectedWindow) return
      const data: unknown = event.data
      if (data && typeof data === 'object' && Reflect.get(data, 'type') === 'pact-sandbox-ready') {
        deliverHtmlOnce()
        return
      }
      const shortcutAction = parseSandboxShortcutMessage(event, expectedWindow, nonceToken)
      if (shortcutAction) {
        const frame = iframeRef.current
        if (!frame || frame.closest('[inert], [hidden], [aria-hidden="true"]')) return
        onShortcutRef.current?.(shortcutAction)
        return
      }
      const blockedHref = parseSandboxExternalLinkMessage(event, expectedWindow, nonceToken)
      if (blockedHref) {
        onExternalLinkBlockedRef.current?.(blockedHref)
        return
      }
      if (fullHeight) return
      const nextHeight = parseEmbedHeightMessage(event, expectedWindow, nonceToken)
      if (nextHeight !== undefined) setHeight(nextHeight)
    }
    window.addEventListener('message', onMessage)
    probeSandboxReady()
    return () => {
      window.removeEventListener('message', onMessage)
    }
  }, [mounted, fullHeight, nonceToken, deliverHtmlOnce, probeSandboxReady])

  return (
    <div
      ref={containerRef}
      className={fullHeight ? 'h-full w-full min-h-0' : 'w-full'}
      style={fullHeight ? undefined : { height: `${height}px` }}
      data-pact-html-sandbox
    >
      {mounted ? (
        <iframe
          key={`${reloadKey}:${fullHeight ? '1' : '0'}:${html}`}
          ref={iframeRef}
          title={title ?? t('message.preview.kind_html')}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
          src={frameUrl}
          className="block h-full w-full border-0 bg-surface"
          onLoad={probeSandboxReady}
        />
      ) : (
        <div className="flex h-full w-full items-center justify-center bg-surface-muted/40 text-caption text-tertiary">
          {t('message.preview.paused_offscreen')}
        </div>
      )}
    </div>
  )
}
