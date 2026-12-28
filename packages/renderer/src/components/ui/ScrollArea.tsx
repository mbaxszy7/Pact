import type { PartialOptions } from 'overlayscrollbars'
import type { HTMLAttributes, ReactNode, Ref, RefObject } from 'react'

import { ClickScrollPlugin, OverlayScrollbars } from 'overlayscrollbars'
import { useCallback, useLayoutEffect, useMemo, useRef } from 'react'

export type ScrollAxis = 'both' | 'y' | 'x'
export type ScrollInset = 'default' | 'sheet' | 'compact' | 'sidebar'

export type ScrollHostElement = 'div' | 'span'

type ScrollViewportTagMap = {
  div: HTMLDivElement
  section: HTMLElement
  nav: HTMLElement
  aside: HTMLElement
  ul: HTMLUListElement
  pre: HTMLPreElement
  p: HTMLParagraphElement
  span: HTMLSpanElement
}

export type ScrollViewportElement = keyof ScrollViewportTagMap

/**
 * Inline style properties that OverlayScrollbars' paddingUpdateSegment writes
 * onto the viewport element; restored on destroy so unmounting or cleanup
 * never leaks stale padding/margin/width overrides.
 */
const OS_VIEWPORT_STYLE_PROPS = [
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'top',
  'right',
  'left',
  'width',
] as const

type ViewportStyleSnapshot = ReadonlyArray<readonly [string, string]>

let pluginsRegistered = false

function ensureOverlayScrollbarsPlugins(): void {
  if (pluginsRegistered) return
  OverlayScrollbars.plugin(ClickScrollPlugin)
  pluginsRegistered = true
}

let activeScrollbarInstances = 0
let removeWindowScrollbarGuard: (() => void) | null = null

function isVisibleSidebarScrollbarHandleEvent(event: Event): boolean {
  if (
    event.type === 'pointerdown' &&
    typeof PointerEvent !== 'undefined' &&
    event instanceof PointerEvent &&
    (event.button !== 0 || !event.isPrimary)
  ) {
    return false
  }
  const target = event.target
  if (!(target instanceof Element)) return false
  const handle = target.closest('.os-scrollbar-handle')
  if (!handle) return false
  const bar = handle.closest('.os-scrollbar')
  if (!bar) return false
  if (bar.parentElement?.getAttribute('data-pact-scroll-inset') !== 'sidebar') {
    return false
  }
  if (
    !bar.classList.contains('os-scrollbar-visible') ||
    bar.classList.contains('os-scrollbar-unusable')
  ) {
    return false
  }
  if (
    typeof PointerEvent !== 'undefined' &&
    event instanceof PointerEvent &&
    event.pointerType === 'touch' &&
    bar.classList.contains('os-scrollbar-auto-hide-hidden') &&
    !bar.classList.contains('os-scrollbar-interaction')
  ) {
    return false
  }
  return true
}

function retainWindowScrollbarGuard(): () => void {
  if (typeof window === 'undefined') return () => {}
  activeScrollbarInstances += 1
  if (!removeWindowScrollbarGuard) {
    const guard = (event: Event): void => {
      if (isVisibleSidebarScrollbarHandleEvent(event)) {
        event.preventDefault()
      }
    }
    window.addEventListener('pointerdown', guard, true)
    window.addEventListener('dblclick', guard, true)
    removeWindowScrollbarGuard = () => {
      window.removeEventListener('pointerdown', guard, true)
      window.removeEventListener('dblclick', guard, true)
    }
  }
  let released = false
  return () => {
    if (released) return
    released = true
    activeScrollbarInstances = Math.max(0, activeScrollbarInstances - 1)
    if (activeScrollbarInstances === 0 && removeWindowScrollbarGuard) {
      removeWindowScrollbarGuard()
      removeWindowScrollbarGuard = null
    }
  }
}

function canUseOverlayScrollbars(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof document !== 'undefined' &&
    typeof ResizeObserver !== 'undefined'
  )
}

function snapshotViewportStyles(viewport: HTMLElement): ViewportStyleSnapshot {
  return OS_VIEWPORT_STYLE_PROPS.map((prop) => [prop, viewport.style.getPropertyValue(prop)])
}

function restoreViewportStyles(viewport: HTMLElement, snapshot: ViewportStyleSnapshot): void {
  for (const [prop, value] of snapshot) {
    if (value) viewport.style.setProperty(prop, value)
    else viewport.style.removeProperty(prop)
  }
}

function buildOptions(
  axis: ScrollAxis,
  autoHide: 'scroll' | 'move' | 'leave' | 'never',
  enabled: boolean,
): PartialOptions {
  return {
    paddingAbsolute: false,
    showNativeOverlaidScrollbars: false,
    overflow: {
      x: !enabled || axis === 'y' ? 'hidden' : 'scroll',
      y: !enabled || axis === 'x' ? 'hidden' : 'scroll',
    },
    scrollbars: {
      theme: 'os-theme-pact',
      visibility: enabled ? 'auto' : 'hidden',
      autoHide,
      autoHideDelay: 800,
      autoHideSuspend: false,
      dragScroll: true,
      clickScroll: true,
    },
  }
}

function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (!ref) return
  if (typeof ref === 'function') {
    ref(value)
    return
  }
  ref.current = value
}

export interface UsePactScrollbarsOptions {
  readonly hostRef: RefObject<HTMLElement | null>
  readonly viewportRef: RefObject<HTMLElement | null>
  readonly axis?: ScrollAxis | undefined
  readonly enabled?: boolean | undefined
  readonly autoHide?: 'scroll' | 'move' | 'leave' | 'never' | undefined
  readonly guardSidebarHandle?: boolean | undefined
}

/**
 * Attaches Pact's unified cross-platform OverlayScrollbars instance directly to
 * caller-owned `hostRef` and `viewportRef` elements without moving React children.
 *
 * Initializes synchronously in `useLayoutEffect` (before parent/sibling layout effects)
 * and toggles `enabled` via live `instance.options()` updates instead of destroy/re-init
 * so child iframes, focus, selections, and scroll positions are never clobbered.
 */
export function usePactScrollbars({
  hostRef,
  viewportRef,
  axis = 'both',
  enabled = true,
  autoHide = 'scroll',
  guardSidebarHandle = false,
}: UsePactScrollbarsOptions): void {
  const options = useMemo(() => buildOptions(axis, autoHide, enabled), [axis, autoHide, enabled])
  const latestOptionsRef = useRef(options)
  const appliedOptionsRef = useRef<PartialOptions | null>(null)
  const instanceRef = useRef<OverlayScrollbars | null>(null)

  useLayoutEffect(() => {
    if (!canUseOverlayScrollbars()) return undefined
    const host = hostRef.current
    const viewport = viewportRef.current
    if (!host || !viewport) return undefined

    ensureOverlayScrollbarsPlugins()
    const prevScrollTop = viewport.scrollTop
    const prevScrollLeft = viewport.scrollLeft
    const priorStyles = snapshotViewportStyles(viewport)
    const initialOptions = latestOptionsRef.current

    const instance = OverlayScrollbars(
      {
        target: host,
        elements: {
          viewport,
          content: viewport,
          padding: false,
        },
        cancel: {
          nativeScrollbarsOverlaid: false,
        },
      },
      initialOptions,
    )
    instanceRef.current = instance
    appliedOptionsRef.current = initialOptions

    if (prevScrollTop !== 0) viewport.scrollTop = prevScrollTop
    if (prevScrollLeft !== 0) viewport.scrollLeft = prevScrollLeft

    return () => {
      if (OverlayScrollbars.valid(instance)) instance.destroy()
      if (instanceRef.current === instance) {
        instanceRef.current = null
        appliedOptionsRef.current = null
      }
      restoreViewportStyles(viewport, priorStyles)
    }
  }, [hostRef, viewportRef])

  useLayoutEffect(() => {
    if (!guardSidebarHandle || !canUseOverlayScrollbars()) return undefined
    return retainWindowScrollbarGuard()
  }, [guardSidebarHandle])

  useLayoutEffect(() => {
    latestOptionsRef.current = options
    const instance = instanceRef.current
    if (!OverlayScrollbars.valid(instance) || appliedOptionsRef.current === options) return
    appliedOptionsRef.current = options
    instance.options(options, true)
    instance.update(true)
  }, [options])
}

export interface UseTextareaScrollbarsOptions {
  readonly hostRef: RefObject<HTMLElement | null>
  readonly textareaRef: RefObject<HTMLTextAreaElement | null>
  readonly axis?: ScrollAxis | undefined
  readonly enabled?: boolean | undefined
  readonly contentKey?: string | number | undefined
}

/**
 * Attaches OverlayScrollbars to a native `<textarea>` using an explicit React-owned
 * host container so textarea scrolling stays zero-shift and visually unified.
 *
 * Initializes synchronously in `useLayoutEffect` and preserves textarea scroll,
 * selection, and focus across initialization.
 */
export function useTextareaScrollbars({
  hostRef,
  textareaRef,
  axis = 'both',
  enabled = true,
  contentKey,
}: UseTextareaScrollbarsOptions): void {
  const options = useMemo(() => buildOptions(axis, 'scroll', enabled), [axis, enabled])
  const latestOptionsRef = useRef(options)
  const appliedOptionsRef = useRef<PartialOptions | null>(null)
  const instanceRef = useRef<OverlayScrollbars | null>(null)

  useLayoutEffect(() => {
    if (!canUseOverlayScrollbars()) return undefined
    const host = hostRef.current
    const textarea = textareaRef.current
    if (!host || !textarea) return undefined

    ensureOverlayScrollbarsPlugins()
    const prevScrollTop = textarea.scrollTop
    const prevScrollLeft = textarea.scrollLeft
    const wasFocused = document.activeElement === textarea
    const selectionStart = textarea.selectionStart
    const selectionEnd = textarea.selectionEnd
    const selectionDirection = textarea.selectionDirection ?? undefined
    const priorStyles = snapshotViewportStyles(textarea)
    const initialOptions = latestOptionsRef.current

    const instance = OverlayScrollbars(
      {
        target: host,
        elements: {
          viewport: textarea,
          content: textarea,
          padding: false,
        },
        cancel: {
          nativeScrollbarsOverlaid: false,
        },
      },
      initialOptions,
    )
    instanceRef.current = instance
    appliedOptionsRef.current = initialOptions

    if (wasFocused && document.activeElement !== textarea) {
      textarea.focus({ preventScroll: true })
    }
    if (wasFocused && selectionStart !== null && selectionEnd !== null) {
      textarea.setSelectionRange(selectionStart, selectionEnd, selectionDirection)
    }
    if (prevScrollTop !== 0) textarea.scrollTop = prevScrollTop
    if (prevScrollLeft !== 0) textarea.scrollLeft = prevScrollLeft

    const handleInput = (): void => {
      if (OverlayScrollbars.valid(instance)) instance.update()
    }
    textarea.addEventListener('input', handleInput)

    return () => {
      textarea.removeEventListener('input', handleInput)
      if (OverlayScrollbars.valid(instance)) instance.destroy()
      if (instanceRef.current === instance) {
        instanceRef.current = null
        appliedOptionsRef.current = null
      }
      restoreViewportStyles(textarea, priorStyles)
    }
  }, [hostRef, textareaRef])

  useLayoutEffect(() => {
    latestOptionsRef.current = options
    const instance = instanceRef.current
    if (!OverlayScrollbars.valid(instance) || appliedOptionsRef.current === options) return
    appliedOptionsRef.current = options
    instance.options(options, true)
    instance.update(true)
  }, [options])

  useLayoutEffect(() => {
    if (!enabled || contentKey === undefined) return
    const instance = instanceRef.current
    if (OverlayScrollbars.valid(instance)) instance.update(true)
  }, [contentKey, enabled])
}

export interface ScrollAreaProps<E extends ScrollViewportElement = 'div'> extends Omit<
  HTMLAttributes<ScrollViewportTagMap[E]>,
  'className' | 'children'
> {
  readonly as?: E | undefined
  readonly hostAs?: ScrollHostElement | undefined
  readonly axis?: ScrollAxis | undefined
  readonly inset?: ScrollInset | undefined
  readonly enabled?: boolean | undefined
  readonly autoHide?: 'scroll' | 'move' | 'leave' | 'never' | undefined
  /**
   * Applied to the outer OverlayScrollbars host (sizing, max-height, borders, bg, padding).
   * NOTE: Padding MUST live here rather than `viewportClassName`, because OverlayScrollbars
   * computes viewport inline padding/margin/width directly from the host's computed padding.
   */
  readonly className?: string | undefined
  /**
   * Applied to the inner scrolling viewport (flex/space-y layout, typography, focus outline).
   * Do not pass padding, margin, or width utilities here; OverlayScrollbars owns those on viewport.
   */
  readonly viewportClassName?: string | undefined
  readonly hostRef?: Ref<HTMLDivElement> | undefined
  readonly viewportRef?: Ref<ScrollViewportTagMap[E]> | undefined
  readonly hostProps?: HTMLAttributes<HTMLElement> | undefined
  readonly children?: ReactNode | undefined
}

/**
 * Unified cross-platform overlay scroll container backed by OverlayScrollbars v2.
 * Preserves native scroll physics, virtualizer refs, and `position: sticky` while
 * eliminating Windows classic scrollbar layout shifts on both vertical and horizontal axes.
 */
export function ScrollArea<E extends ScrollViewportElement = 'div'>({
  as,
  hostAs = 'div',
  axis = 'both',
  inset = 'default',
  enabled = true,
  autoHide = 'scroll',
  className,
  viewportClassName,
  hostRef: externalHostRef,
  viewportRef: externalViewportRef,
  hostProps,
  children,
  ...viewportProps
}: ScrollAreaProps<E>): React.JSX.Element {
  const internalHostRef = useRef<HTMLElement>(null)
  const internalViewportRef = useRef<HTMLElement>(null)

  usePactScrollbars({
    hostRef: internalHostRef,
    viewportRef: internalViewportRef,
    axis,
    enabled,
    autoHide,
    guardSidebarHandle: inset === 'sidebar',
  })

  const setDivHostRef = useCallback(
    (node: HTMLDivElement | null): void => {
      internalHostRef.current = node
      assignRef(externalHostRef, node)
    },
    [externalHostRef],
  )

  const setSpanHostRef = useCallback((node: HTMLSpanElement | null): void => {
    internalHostRef.current = node
  }, [])

  const setViewportRef = useCallback(
    (node: ScrollViewportTagMap[E] | null): void => {
      internalViewportRef.current = node
      assignRef(externalViewportRef, node)
    },
    [externalViewportRef],
  )

  const hostClassName = [hostProps?.className, className, enabled ? undefined : 'overflow-hidden']
    .filter(Boolean)
    .join(' ')

  const mergedViewportClassName = [enabled ? undefined : 'overflow-hidden', viewportClassName]
    .filter(Boolean)
    .join(' ')
  const ViewportTag: ScrollViewportElement = as ?? 'div'

  const viewportElement = (
    <ViewportTag
      {...(viewportProps as HTMLAttributes<HTMLElement>)}
      ref={setViewportRef as Ref<never>}
      data-overlayscrollbars-contents=""
      data-pact-scroll-fallback={enabled ? axis : undefined}
      className={mergedViewportClassName || undefined}
    >
      {children}
    </ViewportTag>
  )

  if (hostAs === 'span') {
    return (
      <span
        {...hostProps}
        ref={setSpanHostRef}
        data-overlayscrollbars-initialize=""
        data-pact-scroll-inset={inset === 'default' ? undefined : inset}
        className={hostClassName || undefined}
      >
        {viewportElement}
      </span>
    )
  }

  return (
    <div
      {...hostProps}
      ref={setDivHostRef}
      data-overlayscrollbars-initialize=""
      data-pact-scroll-inset={inset === 'default' ? undefined : inset}
      className={hostClassName || undefined}
    >
      {viewportElement}
    </div>
  )
}
