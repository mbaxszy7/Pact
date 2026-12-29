import { Check, MessageSquarePlus, Plus, RotateCcw } from 'lucide-react'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import type {
  AnchoredComment,
  CodeTrail,
  CodeTrailStep,
  WorkspaceFileChange,
  WorkspaceReviewDecision,
} from '@pact/contracts'

import type { CodeTrailDisplayThread } from '../../app/useCodeTrail'
import type { ProjectFileTarget } from '../conversation/MessageMarkdown'

import { useI18n } from '../../i18n/LocaleProvider'
import {
  CodeReviewInlineCommentCard,
  CodeReviewInlineCommentComposer,
  type InlineCommentTrailStepMeta,
} from './CodeReviewInlineComments'
import {
  CodeTrailCalloutCard,
  CodeTrailQaCollapsible,
  type CodeTrailQaMemoryEntry,
} from './CodeTrailOverlayCards'
import {
  estimateInlineCommentZoneHeight,
  isMonacoModelAlignedWithPath,
  useMonacoCodeReviewInteractions,
  useMonacoEditorPaneBounds,
  useMonacoPlaceholderZones,
  type CodeReviewSymbolJumpTrigger,
  type MonacoBoundsEditorLike,
  type MonacoInteractionsEditorLike,
  type MonacoPlaceholderZonesEditorLike,
  type NormalizedDiffHunk,
  type PlaceholderZoneSpec,
} from './project-code-review-addons'

export const MAX_INLINE_HUNK_ZONES = 80
const DEFAULT_EDITOR_PADDING_PX = 12
const TRAIL_REVEAL_SETTLE_TIMEOUT_MS = 520
const SCROLL_NAV_KEYS = new Set(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'])

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/**
 * Computes the optical vertical `scrollTop` that centers `[anchor code + CodeTrailCalloutCard]`
 * in the editor viewport, clamping tall multi-dozen-line code ranges so the trailing anchor lines
 * and full callout card (including its Prev/Next bar) stay comfortably centered and unclipped.
 */
export function computeCodeTrailOpticalScrollTop(input: {
  readonly viewportHeight: number
  readonly anchorTop: number
  readonly lineBottom: number
  readonly zoneHeight: number
}): number {
  const viewportHeight = Math.max(200, input.viewportHeight)
  const zoneHeight = Math.max(120, input.zoneHeight)
  const focalBottom = input.lineBottom + zoneHeight
  const maxLeadingCodePx = Math.min(220, Math.round(viewportHeight * 0.28))
  const effectiveTop = Math.max(input.anchorTop, input.lineBottom - maxLeadingCodePx)
  const windowHeight = Math.max(1, focalBottom - effectiveTop)

  if (windowHeight <= viewportHeight - 32) {
    const windowCenter = effectiveTop + windowHeight / 2
    return Math.max(0, Math.round(windowCenter - viewportHeight * 0.45))
  }
  const topAnchor = Math.max(input.anchorTop, input.lineBottom - 56)
  return Math.max(0, Math.round(topAnchor - 16))
}

export interface ActiveInlineComposerOverlayState {
  readonly path: string
  readonly sourceContentHash: string
  readonly startLine: number
  readonly endLine: number
  readonly trailId?: string | undefined
  readonly trailStepId?: string | undefined
  readonly trailStepMeta?: InlineCommentTrailStepMeta | undefined
  readonly openNonce: number
  readonly draftBody: string
  readonly submitting: boolean
  readonly error?: string | undefined
}

interface SpotlightModelLike {
  isDisposed?: () => boolean
  deltaDecorations?: (
    oldDecorations: string[],
    newDecorations: monaco.editor.IModelDeltaDecoration[],
  ) => string[]
}

function asSpotlightModel(value: unknown): SpotlightModelLike | null {
  if (!value || typeof value !== 'object') return null
  const deltaDecorations = Reflect.get(value, 'deltaDecorations')
  if (typeof deltaDecorations !== 'function') return null
  const isDisposed = Reflect.get(value, 'isDisposed')
  return {
    ...(typeof isDisposed === 'function'
      ? { isDisposed: () => Boolean(Reflect.apply(isDisposed, value, [])) }
      : {}),
    deltaDecorations: (oldDecorations, newDecorations) => {
      const result: unknown = Reflect.apply(deltaDecorations, value, [
        oldDecorations,
        newDecorations,
      ])
      return Array.isArray(result)
        ? result.filter((item): item is string => typeof item === 'string')
        : []
    },
  }
}

export type CodeReviewOverlayEditorLike = MonacoPlaceholderZonesEditorLike &
  MonacoInteractionsEditorLike &
  MonacoBoundsEditorLike & {
    onDidChangeModel?: (listener: () => void) => monaco.IDisposable
    getBottomForLineNumber?: ((lineNumber: number) => number) | undefined
    getScrollHeight?: (() => number) | undefined
    setScrollTop?:
      | ((newScrollTop: number, scrollType?: monaco.editor.ScrollType) => void)
      | undefined
    updateOptions?: ((newOptions: monaco.editor.IEditorOptions) => void) | undefined
    deltaDecorations?: (
      oldDecorations: string[],
      newDecorations: monaco.editor.IModelDeltaDecoration[],
    ) => string[]
  }

export interface ActiveCodeTrailOverlayData {
  readonly trail: CodeTrail
  readonly step: CodeTrailStep
  readonly stepIndex: number
  readonly returnToStepNonce?: number | undefined
  readonly isStepStale: boolean
  readonly stepThreads: readonly CodeTrailDisplayThread[]
  readonly standaloneThreadsByLine: ReadonlyMap<number, readonly CodeTrailDisplayThread[]>
  readonly hasOlderThreads: boolean
  readonly onSelectStep: (index: number) => void
  readonly onPrevStep: () => void
  readonly onNextStep: () => void
  readonly onExitTrail: () => void
  readonly onAskStep: () => void
  readonly onLocateInChat?: ((messageId: string) => void) | undefined
  readonly onOpenProjectFile?: ((target: ProjectFileTarget) => void) | undefined
  readonly onTrailZoneVisibleChange?: ((visible: boolean) => void) | undefined
}

export interface CodeReviewEditorOverlayProps {
  readonly editor: CodeReviewOverlayEditorLike | undefined
  readonly secondaryEditor?:
    | (MonacoInteractionsEditorLike & {
        updateOptions?: ((newOptions: monaco.editor.IEditorOptions) => void) | undefined
      })
    | undefined
  readonly activePath: string | undefined
  readonly secondaryFilePath?: string | undefined
  readonly effectiveMode: 'diff' | 'file'
  readonly changeKind: WorkspaceFileChange['kind'] | undefined
  readonly isChangedFile: boolean
  readonly isRetainedLoading: boolean
  readonly compactMobileLayout?: boolean | undefined
  readonly canComment: boolean
  readonly acceptDisabled?: boolean | undefined
  readonly rejecting: boolean
  readonly rejectDisabledForFile: boolean
  readonly hunks: readonly NormalizedDiffHunk[]
  readonly activeFileDecisions: ReadonlyMap<string, WorkspaceReviewDecision> | undefined
  readonly isWholeFileAccepted: boolean
  readonly activeFileDraftComments: readonly AnchoredComment[]
  readonly inlineComposer: ActiveInlineComposerOverlayState | undefined
  readonly codeTrailOverlay?: ActiveCodeTrailOverlayData | undefined
  readonly onOpenLineComposer: (lineNumber: number, endLine?: number) => void
  readonly onComposerDraftChange: (value: string) => void
  readonly onSaveInlineComment: (body: string) => Promise<void>
  readonly onCancelInlineComposer: () => void
  readonly onRemoveCommentDraft: (commentId: string) => void
  readonly onAcceptHunk: (hunk: NormalizedDiffHunk) => void
  readonly onRejectHunk: (hunk: NormalizedDiffHunk) => void
  readonly onSymbolJump: (trigger: CodeReviewSymbolJumpTrigger) => void
}

/**
 * Isolated Monaco overlay host owning placeholder view zones, gutter hover, and pane bounds
 * so 60fps editor scroll updates never re-render the Explorer rail, tab strip, or walkthrough bar.
 */
export function CodeReviewEditorOverlay({
  editor,
  secondaryEditor,
  activePath,
  secondaryFilePath,
  effectiveMode,
  changeKind,
  isChangedFile,
  isRetainedLoading,
  compactMobileLayout = false,
  canComment,
  acceptDisabled = false,
  rejecting,
  rejectDisabledForFile,
  hunks,
  activeFileDecisions,
  isWholeFileAccepted,
  activeFileDraftComments,
  inlineComposer,
  codeTrailOverlay,
  onOpenLineComposer,
  onComposerDraftChange,
  onSaveInlineComment,
  onCancelInlineComposer,
  onRemoveCommentDraft,
  onAcceptHunk,
  onRejectHunk,
  onSymbolJump,
}: CodeReviewEditorOverlayProps): React.JSX.Element {
  const { t } = useI18n()
  const overlayRef = useRef<HTMLDivElement>(null)

  const { hoveredGutterLine } = useMonacoCodeReviewInteractions({
    editor,
    secondaryEditor,
    filePath: isRetainedLoading ? undefined : activePath,
    secondaryFilePath: isRetainedLoading ? undefined : (secondaryFilePath ?? activePath),
    canComment: canComment && !isRetainedLoading,
    onGutterCommentLine: (line) => onOpenLineComposer(line),
    onSymbolJump,
  })

  const editorPaneBounds = useMonacoEditorPaneBounds(editor, overlayRef)
  const codeColumnLeft = editorPaneBounds?.contentLeft ?? 68
  const codeColumnRightInset = editorPaneBounds?.rightInset ?? 24
  const useCompactMobile = compactMobileLayout && !editorPaneBounds?.isSideBySide
  const overlayEffectiveWidth = editorPaneBounds
    ? useCompactMobile
      ? editorPaneBounds.left + editorPaneBounds.width
      : editorPaneBounds.width
    : 760
  const cardInsetLeft = useCompactMobile ? 12 : codeColumnLeft
  const cardInsetRight = useCompactMobile ? 12 : codeColumnRightInset
  const commentAvailableTextWidth = Math.min(
    614,
    Math.max(160, overlayEffectiveWidth - cardInsetLeft - cardInsetRight - 26),
  )

  const activeTrailId = codeTrailOverlay?.trail.trailId ?? ''
  const [qaMemoryState, setQaMemoryState] = useState<{
    readonly trailId: string
    readonly entries: ReadonlyMap<string, CodeTrailQaMemoryEntry>
  }>(() => ({ trailId: activeTrailId, entries: new Map() }))
  const qaMemoryEntries =
    qaMemoryState.trailId === activeTrailId ? qaMemoryState.entries : undefined
  const updateQaMemory = useCallback(
    (memoryKey: string, nextEntry: CodeTrailQaMemoryEntry) => {
      setQaMemoryState((prev) => {
        const base = prev.trailId === activeTrailId ? prev.entries : new Map()
        const next = new Map(base)
        next.set(memoryKey, nextEntry)
        return { trailId: activeTrailId, entries: next }
      })
    },
    [activeTrailId],
  )

  const compactHunkMode = hunks.length > MAX_INLINE_HUNK_ZONES
  const activeTrailZoneId = codeTrailOverlay
    ? `trail:step:${codeTrailOverlay.trail.trailId}:${codeTrailOverlay.step.stepId}`
    : undefined
  const activeTrailRevealKey =
    codeTrailOverlay && codeTrailOverlay.step.filePath === activePath
      ? `${codeTrailOverlay.trail.trailId}:${codeTrailOverlay.step.stepId}:${codeTrailOverlay.returnToStepNonce ?? 0}`
      : undefined
  const trailHeightsScopeKey = `${activePath ?? ''}:${activeTrailZoneId ?? ''}`
  const [measuredTrailHeightsState, setMeasuredTrailHeightsState] = useState<{
    readonly scopeKey: string
    readonly heights: ReadonlyMap<string, number>
  }>(() => ({ scopeKey: '', heights: new Map() }))
  const measuredTrailHeights =
    measuredTrailHeightsState.scopeKey === trailHeightsScopeKey
      ? measuredTrailHeightsState.heights
      : undefined
  const reportZoneHeight = useCallback(
    (id: string, height: number) => {
      const rounded = Math.max(44, Math.min(540, Math.round(height)))
      setMeasuredTrailHeightsState((prev) => {
        const base = prev.scopeKey === trailHeightsScopeKey ? prev.heights : new Map()
        if (base.get(id) === rounded && prev.scopeKey === trailHeightsScopeKey) return prev
        const next = new Map(base)
        next.set(id, rounded)
        return { scopeKey: trailHeightsScopeKey, heights: next }
      })
    },
    [trailHeightsScopeKey],
  )
  const handleActiveStepHeight = useCallback(
    (height: number) => {
      if (activeTrailZoneId) reportZoneHeight(activeTrailZoneId, height)
    },
    [activeTrailZoneId, reportZoneHeight],
  )

  const activeStepZoneHeight = useMemo(() => {
    if (!codeTrailOverlay || !activeTrailZoneId) return 180
    return (
      measuredTrailHeights?.get(activeTrailZoneId) ??
      Math.max(
        148,
        estimateInlineCommentZoneHeight(codeTrailOverlay.step.body, commentAvailableTextWidth) +
          (codeTrailOverlay.stepThreads.length > 0 ? 104 : 64),
      )
    )
  }, [activeTrailZoneId, codeTrailOverlay, commentAvailableTextWidth, measuredTrailHeights])

  const hasActiveTrailOnFile = Boolean(
    editor &&
    !isRetainedLoading &&
    codeTrailOverlay &&
    codeTrailOverlay.step.filePath === activePath,
  )
  const keepTrailBottomPadding = Boolean(
    editor &&
    codeTrailOverlay &&
    (codeTrailOverlay.step.filePath === activePath || isRetainedLoading),
  )

  // Grant temporary bottom scroll room while a Code Trail step is active on this file so steps near
  // the end of a file can still center optically in the viewport; restore cleanly on exit.
  const appliedBottomPaddingRef = useRef<number>(DEFAULT_EDITOR_PADDING_PX)
  useLayoutEffect(() => {
    if (!editor?.updateOptions) return undefined
    const applyBottomPadding = (bottom: number): void => {
      if (
        Math.abs(bottom - appliedBottomPaddingRef.current) < 8 &&
        bottom !== DEFAULT_EDITOR_PADDING_PX
      ) {
        return
      }
      if (bottom === appliedBottomPaddingRef.current) return
      appliedBottomPaddingRef.current = bottom
      editor.updateOptions?.({
        padding: { top: DEFAULT_EDITOR_PADDING_PX, bottom },
      })
      secondaryEditor?.updateOptions?.({
        padding: { top: DEFAULT_EDITOR_PADDING_PX, bottom },
      })
    }
    if (!keepTrailBottomPadding) {
      applyBottomPadding(DEFAULT_EDITOR_PADDING_PX)
      return undefined
    }
    const syncPadding = (): void => {
      const viewportHeight = editor.getLayoutInfo().height || 720
      const desiredBottom = Math.max(DEFAULT_EDITOR_PADDING_PX, Math.round(viewportHeight * 0.52))
      applyBottomPadding(desiredBottom)
    }
    syncPadding()
    const layoutDisp = editor.onDidLayoutChange(syncPadding)
    return () => {
      layoutDisp.dispose()
      if (appliedBottomPaddingRef.current !== DEFAULT_EDITOR_PADDING_PX) {
        appliedBottomPaddingRef.current = DEFAULT_EDITOR_PADDING_PX
        try {
          editor.updateOptions?.({
            padding: { top: DEFAULT_EDITOR_PADDING_PX, bottom: DEFAULT_EDITOR_PADDING_PX },
          })
          secondaryEditor?.updateOptions?.({
            padding: { top: DEFAULT_EDITOR_PADDING_PX, bottom: DEFAULT_EDITOR_PADDING_PX },
          })
        } catch {
          // Ignore disposed editor cleanup.
        }
      }
    }
  }, [editor, keepTrailBottomPadding, secondaryEditor])

  const zoneSpecs = useMemo<PlaceholderZoneSpec[]>(() => {
    if (isRetainedLoading) return []
    const specs: PlaceholderZoneSpec[] = []
    if (effectiveMode === 'diff' && isChangedFile && !compactHunkMode) {
      for (const hunk of hunks) {
        specs.push({
          id: `hunk:${hunk.hunkKey}`,
          afterLineNumber: Math.max(0, hunk.anchorLine - 1),
          heightInPx: 34,
        })
      }
    }
    if (codeTrailOverlay && activeTrailZoneId && codeTrailOverlay.step.filePath === activePath) {
      specs.push({
        id: activeTrailZoneId,
        afterLineNumber: codeTrailOverlay.step.endLine,
        heightInPx: activeStepZoneHeight,
      })
    }
    if (codeTrailOverlay) {
      for (const [lineNumber, lineThreads] of codeTrailOverlay.standaloneThreadsByLine) {
        if (lineThreads.length === 0) continue
        const zoneId = `trail-qa:${lineNumber}`
        specs.push({
          id: zoneId,
          afterLineNumber: lineNumber,
          heightInPx: measuredTrailHeights?.get(zoneId) ?? 48,
        })
      }
    }
    for (const comment of activeFileDraftComments) {
      if (comment.anchor.type !== 'file') continue
      specs.push({
        id: `comment:${comment.id}`,
        afterLineNumber: comment.anchor.endLine,
        heightInPx: estimateInlineCommentZoneHeight(comment.body, commentAvailableTextWidth),
      })
    }
    if (inlineComposer && inlineComposer.path === activePath) {
      specs.push({
        id: 'composer:active',
        afterLineNumber: inlineComposer.endLine,
        heightInPx: 144,
      })
    }
    return specs
  }, [
    activeFileDraftComments,
    activePath,
    activeStepZoneHeight,
    activeTrailZoneId,
    codeTrailOverlay,
    commentAvailableTextWidth,
    compactHunkMode,
    effectiveMode,
    hunks,
    inlineComposer,
    isChangedFile,
    isRetainedLoading,
    measuredTrailHeights,
  ])

  const zoneLayouts = useMonacoPlaceholderZones(
    editor,
    zoneSpecs,
    isRetainedLoading ? undefined : activePath,
  )
  const revealedComposerNonceRef = useRef<number | undefined>(undefined)
  const onTrailZoneVisibleChangeRef = useRef(codeTrailOverlay?.onTrailZoneVisibleChange)
  useLayoutEffect(() => {
    onTrailZoneVisibleChangeRef.current = codeTrailOverlay?.onTrailZoneVisibleChange
  }, [codeTrailOverlay?.onTrailZoneVisibleChange])

  const revealTimeoutRef = useRef<number | undefined>(undefined)
  const revealStateRef = useRef<{ key: string | undefined; revealing: boolean }>({
    key: undefined,
    revealing: false,
  })
  const userInteractedRef = useRef<{ revealKey: string | undefined; interacted: boolean }>({
    revealKey: undefined,
    interacted: false,
  })
  const prevCenteredRef = useRef<
    | {
        readonly revealKey: string
        readonly trailId: string
        readonly path: string
        readonly mode: 'diff' | 'file'
        lastScrollTop: number
      }
    | undefined
  >(undefined)

  const activeTrailZoneVisible = Boolean(
    activeTrailZoneId && zoneLayouts[activeTrailZoneId]?.visible,
  )
  const activeTrailZoneVisibleRef = useRef(activeTrailZoneVisible)
  useLayoutEffect(() => {
    activeTrailZoneVisibleRef.current = activeTrailZoneVisible
  }, [activeTrailZoneVisible])

  const publishTrailZoneVisibility = useCallback((revealKey: string | undefined): void => {
    if (!revealKey) return
    const pendingOrRevealing =
      revealStateRef.current.key !== revealKey || revealStateRef.current.revealing
    onTrailZoneVisibleChangeRef.current?.(activeTrailZoneVisibleRef.current || pendingOrRevealing)
  }, [])

  useEffect(() => {
    if (!activeTrailRevealKey) {
      prevCenteredRef.current = undefined
      revealStateRef.current = { key: undefined, revealing: false }
      userInteractedRef.current = { revealKey: undefined, interacted: false }
      return undefined
    }
    userInteractedRef.current = { revealKey: activeTrailRevealKey, interacted: false }
    const editorDom = editor?.getDomNode?.()
    const overlayDom = overlayRef.current
    const markUserInteracted = (): void => {
      if (userInteractedRef.current.revealKey === activeTrailRevealKey) {
        userInteractedRef.current.interacted = true
      }
      if (revealTimeoutRef.current !== undefined) {
        window.clearTimeout(revealTimeoutRef.current)
        revealTimeoutRef.current = undefined
      }
      if (revealStateRef.current.key === activeTrailRevealKey && revealStateRef.current.revealing) {
        revealStateRef.current = { key: activeTrailRevealKey, revealing: false }
        publishTrailZoneVisibility(activeTrailRevealKey)
      }
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (SCROLL_NAV_KEYS.has(event.key)) markUserInteracted()
    }
    editorDom?.addEventListener('wheel', markUserInteracted, { passive: true })
    editorDom?.addEventListener('touchmove', markUserInteracted, { passive: true })
    editorDom?.addEventListener('pointerdown', markUserInteracted, { passive: true })
    editorDom?.addEventListener('keydown', onKeyDown, { passive: true })
    overlayDom?.addEventListener('pointerdown', markUserInteracted, { passive: true })
    return () => {
      editorDom?.removeEventListener('wheel', markUserInteracted)
      editorDom?.removeEventListener('touchmove', markUserInteracted)
      editorDom?.removeEventListener('pointerdown', markUserInteracted)
      editorDom?.removeEventListener('keydown', onKeyDown)
      overlayDom?.removeEventListener('pointerdown', markUserInteracted)
    }
  }, [activeTrailRevealKey, editor, publishTrailZoneVisibility])

  // Optically center `[anchor code + CodeTrailCalloutCard]` after `useMonacoPlaceholderZones`
  // mounts the step's ViewZone on the aligned model (smooth scroll within same file, immediate across files).
  const diffHunkCount = hunks.length
  useEffect(() => {
    if (
      !editor ||
      !editor.setScrollTop ||
      !hasActiveTrailOnFile ||
      !codeTrailOverlay ||
      !activeTrailRevealKey ||
      !activePath
    ) {
      return undefined
    }
    const centerIfAligned = (): void => {
      if (!isMonacoModelAlignedWithPath(editor.getModel?.(), activePath, { requireModel: true })) {
        publishTrailZoneVisibility(activeTrailRevealKey)
        return
      }
      const rawModel = editor.getModel?.()
      const rawLineCountFn =
        rawModel && typeof rawModel === 'object' ? Reflect.get(rawModel, 'getLineCount') : undefined
      const modelLineCount =
        typeof rawLineCountFn === 'function'
          ? Number(Reflect.apply(rawLineCountFn, rawModel, []))
          : undefined
      const lineCount = Math.max(
        1,
        typeof modelLineCount === 'number' && Number.isFinite(modelLineCount)
          ? modelLineCount
          : codeTrailOverlay.step.endLine,
      )
      const clampedStartLine = Math.max(1, Math.min(lineCount, codeTrailOverlay.step.startLine))
      const clampedEndLine = Math.max(
        clampedStartLine,
        Math.min(lineCount, codeTrailOverlay.step.endLine),
      )
      const contextStartLine = Math.max(1, clampedStartLine - 2)
      const anchorTop = editor.getTopForLineNumber(contextStartLine)
      const lineBottom =
        editor.getBottomForLineNumber?.(clampedEndLine) ??
        editor.getTopForLineNumber(clampedEndLine) + 20
      const viewportHeight = editor.getLayoutInfo().height || 720
      const targetScrollTop = computeCodeTrailOpticalScrollTop({
        viewportHeight,
        anchorTop,
        lineBottom,
        zoneHeight: activeStepZoneHeight,
      })

      const prev = prevCenteredRef.current
      if (!prev || prev.revealKey !== activeTrailRevealKey) {
        const isSameFileTransition =
          prev?.trailId === codeTrailOverlay.trail.trailId &&
          prev.path === activePath &&
          prev.mode === effectiveMode
        const scrollType =
          isSameFileTransition && !prefersReducedMotion()
            ? monaco.editor.ScrollType.Smooth
            : monaco.editor.ScrollType.Immediate
        prevCenteredRef.current = {
          revealKey: activeTrailRevealKey,
          trailId: codeTrailOverlay.trail.trailId,
          path: activePath,
          mode: effectiveMode,
          lastScrollTop: targetScrollTop,
        }
        editor.setScrollTop?.(targetScrollTop, scrollType)
        if (revealTimeoutRef.current !== undefined) {
          window.clearTimeout(revealTimeoutRef.current)
          revealTimeoutRef.current = undefined
        }
        if (scrollType === monaco.editor.ScrollType.Smooth || !activeTrailZoneVisibleRef.current) {
          const settleTimeoutMs =
            scrollType === monaco.editor.ScrollType.Smooth ? TRAIL_REVEAL_SETTLE_TIMEOUT_MS : 120
          revealStateRef.current = { key: activeTrailRevealKey, revealing: true }
          publishTrailZoneVisibility(activeTrailRevealKey)
          revealTimeoutRef.current = window.setTimeout(() => {
            revealTimeoutRef.current = undefined
            if (revealStateRef.current.key === activeTrailRevealKey) {
              revealStateRef.current = { key: activeTrailRevealKey, revealing: false }
              publishTrailZoneVisibility(activeTrailRevealKey)
            }
          }, settleTimeoutMs)
        } else {
          revealStateRef.current = { key: activeTrailRevealKey, revealing: false }
          publishTrailZoneVisibility(activeTrailRevealKey)
        }
        return
      }

      // Gentle post-measure / diff-hunk settle calibration while the user has not scrolled or clicked.
      const interacted =
        userInteractedRef.current.revealKey === activeTrailRevealKey &&
        userInteractedRef.current.interacted
      if (
        !interacted &&
        diffHunkCount >= 0 &&
        Math.abs(targetScrollTop - prev.lastScrollTop) > 16
      ) {
        prev.lastScrollTop = targetScrollTop
        editor.setScrollTop?.(targetScrollTop, monaco.editor.ScrollType.Immediate)
      }
    }

    let pendingModelCenterRaf: number | undefined
    centerIfAligned()
    const modelListener = editor.onDidChangeModel?.(() => {
      // Wait one animation frame after model swap so `useMonacoPlaceholderZones` registers the new zone first.
      if (pendingModelCenterRaf !== undefined) {
        window.cancelAnimationFrame(pendingModelCenterRaf)
      }
      pendingModelCenterRaf = window.requestAnimationFrame(() => {
        pendingModelCenterRaf = undefined
        centerIfAligned()
      })
    })
    return () => {
      if (pendingModelCenterRaf !== undefined) {
        window.cancelAnimationFrame(pendingModelCenterRaf)
      }
      modelListener?.dispose()
    }
  }, [
    activePath,
    activeStepZoneHeight,
    activeTrailRevealKey,
    codeTrailOverlay,
    diffHunkCount,
    editor,
    effectiveMode,
    hasActiveTrailOnFile,
    publishTrailZoneVisibility,
  ])

  useEffect(() => {
    if (
      activeTrailRevealKey &&
      revealStateRef.current.key === activeTrailRevealKey &&
      revealStateRef.current.revealing &&
      activeTrailZoneVisible
    ) {
      if (revealTimeoutRef.current !== undefined) {
        window.clearTimeout(revealTimeoutRef.current)
        revealTimeoutRef.current = undefined
      }
      revealStateRef.current = { key: activeTrailRevealKey, revealing: false }
    }
    publishTrailZoneVisibility(activeTrailRevealKey)
  }, [activeTrailRevealKey, activeTrailZoneVisible, publishTrailZoneVisibility])

  useEffect(() => {
    return () => {
      if (revealTimeoutRef.current !== undefined) {
        window.clearTimeout(revealTimeoutRef.current)
        revealTimeoutRef.current = undefined
      }
    }
  }, [])

  // Apply Monaco line-range spotlight decoration for active Code Trail step when file is not stale,
  // re-applying cleanly on pooled `setModel()` swaps and clearing the exact model it attached to.
  const appliedSpotlightRef = useRef<{
    model: SpotlightModelLike | null
    editor: CodeReviewOverlayEditorLike | undefined
    ids: string[]
  }>({ model: null, editor: undefined, ids: [] })

  const spotlightFilePath = codeTrailOverlay?.step.filePath
  const spotlightStartLine = codeTrailOverlay?.step.startLine
  const spotlightEndLine = codeTrailOverlay?.step.endLine
  const spotlightIsStale = Boolean(codeTrailOverlay?.isStepStale)

  useEffect(() => {
    const clear = () => {
      const applied = appliedSpotlightRef.current
      if (applied.ids.length === 0) return
      try {
        if (applied.model) {
          if (!applied.model.isDisposed?.() && applied.model.deltaDecorations) {
            applied.model.deltaDecorations(applied.ids, [])
          }
        } else if (applied.editor?.deltaDecorations) {
          applied.editor.deltaDecorations(applied.ids, [])
        }
      } catch {
        // Ignore disposed model cleanup errors.
      }
      appliedSpotlightRef.current = { model: null, editor: undefined, ids: [] }
    }
    const apply = () => {
      if (
        !editor ||
        isRetainedLoading ||
        !spotlightFilePath ||
        spotlightStartLine === undefined ||
        spotlightEndLine === undefined ||
        spotlightFilePath !== activePath ||
        spotlightIsStale ||
        !isMonacoModelAlignedWithPath(editor.getModel?.(), activePath)
      ) {
        clear()
        return
      }
      clear()
      const decoration: monaco.editor.IModelDeltaDecoration = {
        range: new monaco.Range(
          spotlightStartLine,
          1,
          Math.max(spotlightStartLine, spotlightEndLine),
          1,
        ),
        options: {
          isWholeLine: true,
          className: 'pact-code-trail-spotlight-line',
          marginClassName: 'pact-code-trail-spotlight-gutter',
          lineNumberClassName: 'pact-code-trail-spotlight-linenum',
        },
      }
      try {
        const currentModel = asSpotlightModel(editor.getModel?.())
        if (currentModel && !currentModel.isDisposed?.() && currentModel.deltaDecorations) {
          const ids = currentModel.deltaDecorations([], [decoration])
          appliedSpotlightRef.current = { model: currentModel, editor, ids }
        } else if (editor.deltaDecorations) {
          const ids = editor.deltaDecorations([], [decoration])
          appliedSpotlightRef.current = { model: null, editor, ids }
        }
      } catch {
        appliedSpotlightRef.current = { model: null, editor: undefined, ids: [] }
      }
    }
    apply()
    const modelListener = editor?.onDidChangeModel?.(apply)
    return () => {
      modelListener?.dispose()
      clear()
    }
  }, [
    activePath,
    editor,
    isRetainedLoading,
    spotlightEndLine,
    spotlightFilePath,
    spotlightIsStale,
    spotlightStartLine,
  ])

  // Ensure opening a comment on a tall hunk scrolls its target line into viewport so the virtualized zone mounts.
  useEffect(() => {
    if (!editor || !inlineComposer || inlineComposer.path !== activePath) return
    if (revealedComposerNonceRef.current === inlineComposer.openNonce) return
    revealedComposerNonceRef.current = inlineComposer.openNonce
    editor.revealLineInCenterIfOutsideViewport?.(inlineComposer.endLine)
  }, [activePath, editor, inlineComposer])
  const overlayStyle = editorPaneBounds
    ? {
        left: useCompactMobile ? 0 : editorPaneBounds.left,
        width: overlayEffectiveWidth,
        top: 0,
        bottom: 0,
      }
    : undefined

  const rejectHintTitle = rejectDisabledForFile
    ? t('code_review.hunk.renamed_reject_unsupported')
    : changeKind === 'added'
      ? t('code_review.walkthrough.reject_added_file_hint')
      : undefined

  return (
    <div
      ref={overlayRef}
      data-pact-code-review-overlay
      style={overlayStyle}
      className={`pointer-events-none absolute z-10 overflow-hidden ${overlayStyle ? '' : 'inset-0'}`}
    >
      {hoveredGutterLine && canComment && !isRetainedLoading ? (
        <button
          type="button"
          aria-label={t('code_review.gutter.add_comment_aria', {
            line: hoveredGutterLine.lineNumber,
          })}
          data-pact-cr-gutter-add={hoveredGutterLine.lineNumber}
          style={{
            top: Math.max(0, hoveredGutterLine.top),
            left: (useCompactMobile ? (editorPaneBounds?.left ?? 0) : 0) + 4,
          }}
          className="pointer-events-auto absolute z-20 grid size-5 cursor-pointer place-items-center rounded bg-surface-inverse text-inverse shadow-xs transition-transform hover:scale-105"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onOpenLineComposer(hoveredGutterLine.lineNumber)}
        >
          <Plus aria-hidden="true" className="size-3" strokeWidth={2.5} />
        </button>
      ) : null}

      {effectiveMode === 'diff' && !isRetainedLoading && !compactHunkMode
        ? hunks.map((hunk) => {
            const layout = zoneLayouts[`hunk:${hunk.hunkKey}`]
            if (!layout?.visible) return null
            const hunkDecision = activeFileDecisions?.get(hunk.hunkKey)?.decision
            const isAccepted =
              hunkDecision === 'accepted' || (isWholeFileAccepted && hunkDecision !== 'pending')
            return (
              <div
                key={hunk.hunkKey}
                data-pact-cr-hunk-bar={hunk.hunkKey}
                style={{
                  top: layout.top,
                  height: layout.height,
                  paddingLeft: cardInsetLeft,
                  paddingRight: cardInsetRight,
                }}
                className="pointer-events-none absolute inset-x-0 flex items-center"
              >
                <div className="flex w-full max-w-[680px] items-center gap-1.5 overflow-hidden">
                  <div aria-hidden="true" className="h-px min-w-0 flex-1 bg-border/60" />
                  <div
                    data-pact-cr-hunk-pill={hunk.hunkKey}
                    className={`pointer-events-auto inline-flex max-w-full shrink-0 items-center gap-0.5 rounded-lg border p-0.5 text-[11px] transition-colors ${
                      isAccepted
                        ? 'border-diff-added-foreground/20 bg-surface-raised/95'
                        : 'border-border-strong bg-surface-raised shadow-xs'
                    }`}
                  >
                    <button
                      type="button"
                      disabled={rejecting || acceptDisabled}
                      aria-pressed={isAccepted}
                      data-pact-cr-hunk-accept={hunk.hunkKey}
                      className={`inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-md px-2 font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
                        isAccepted
                          ? 'bg-diff-added/85 text-diff-added-foreground hover:bg-diff-added'
                          : 'text-primary hover:bg-row-hover'
                      }`}
                      onClick={() => onAcceptHunk(hunk)}
                    >
                      <Check aria-hidden="true" className="size-3" strokeWidth={2} />
                      <span>
                        {isAccepted ? t('code_review.hunk.accepted') : t('code_review.hunk.accept')}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={rejecting || rejectDisabledForFile}
                      title={rejectHintTitle}
                      data-pact-cr-hunk-reject={hunk.hunkKey}
                      className={`inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-md px-2 font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
                        isAccepted
                          ? 'text-secondary hover:bg-diff-removed/60 hover:text-diff-removed-foreground focus-visible:text-diff-removed-foreground'
                          : 'text-diff-removed-foreground hover:bg-diff-removed/60'
                      }`}
                      onClick={() => onRejectHunk(hunk)}
                    >
                      <RotateCcw aria-hidden="true" className="size-3" strokeWidth={1.75} />
                      <span>
                        {rejecting ? t('code_review.hunk.rejecting') : t('code_review.hunk.reject')}
                      </span>
                    </button>
                    {canComment ? (
                      <>
                        <span aria-hidden="true" className="mx-0.5 h-3.5 w-px bg-border" />
                        <button
                          type="button"
                          aria-label={t('code_review.hunk.comment_aria')}
                          title={t('code_review.hunk.comment_aria')}
                          data-pact-cr-hunk-comment={hunk.hunkKey}
                          className="grid size-5.5 cursor-pointer place-items-center rounded-md text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                          onClick={() =>
                            onOpenLineComposer(
                              hunk.anchorLine,
                              hunk.modLineCount > 0
                                ? hunk.modStartLine + hunk.modLineCount - 1
                                : hunk.anchorLine,
                            )
                          }
                        >
                          <MessageSquarePlus
                            aria-hidden="true"
                            className="size-3.5"
                            strokeWidth={1.75}
                          />
                        </button>
                      </>
                    ) : null}
                  </div>
                </div>
              </div>
            )
          })
        : null}

      {!isRetainedLoading &&
      codeTrailOverlay &&
      activeTrailZoneId &&
      codeTrailOverlay.step.filePath === activePath &&
      zoneLayouts[activeTrailZoneId]?.visible ? (
        <div
          style={{
            top: zoneLayouts[activeTrailZoneId].top,
            paddingLeft: cardInsetLeft,
            paddingRight: cardInsetRight,
          }}
          className="pointer-events-none absolute inset-x-0 z-20"
        >
          <CodeTrailCalloutCard
            key={`${codeTrailOverlay.trail.trailId}:${codeTrailOverlay.step.stepId}`}
            trail={codeTrailOverlay.trail}
            step={codeTrailOverlay.step}
            stepIndex={codeTrailOverlay.stepIndex}
            isStale={codeTrailOverlay.isStepStale}
            stepThreads={codeTrailOverlay.stepThreads}
            hasOlderThreads={codeTrailOverlay.hasOlderThreads}
            qaMemory={qaMemoryEntries?.get(`step:${codeTrailOverlay.step.stepId}`)}
            onQaMemoryChange={(next) =>
              updateQaMemory(`step:${codeTrailOverlay.step.stepId}`, next)
            }
            onSelectStep={codeTrailOverlay.onSelectStep}
            onPrevStep={codeTrailOverlay.onPrevStep}
            onNextStep={codeTrailOverlay.onNextStep}
            onExitTrail={codeTrailOverlay.onExitTrail}
            onAskHere={codeTrailOverlay.onAskStep}
            onLocateInChat={codeTrailOverlay.onLocateInChat}
            onOpenProjectFile={codeTrailOverlay.onOpenProjectFile}
            onHeightChange={handleActiveStepHeight}
          />
        </div>
      ) : null}

      {!isRetainedLoading && codeTrailOverlay
        ? Array.from(codeTrailOverlay.standaloneThreadsByLine.entries()).map(
            ([lineNumber, lineThreads]) => {
              const zoneId = `trail-qa:${lineNumber}`
              const layout = zoneLayouts[zoneId]
              if (!layout?.visible || lineThreads.length === 0) return null
              const standaloneKey = `${codeTrailOverlay.trail.trailId}:${activePath ?? ''}:${lineNumber}`
              return (
                <div
                  key={standaloneKey}
                  style={{
                    top: layout.top,
                    paddingLeft: cardInsetLeft,
                    paddingRight: cardInsetRight,
                  }}
                  className="pointer-events-none absolute inset-x-0 z-15"
                >
                  <CodeTrailQaCollapsible
                    threads={lineThreads}
                    hasOlder={codeTrailOverlay.hasOlderThreads}
                    standalone
                    memory={qaMemoryEntries?.get(`standalone:${activePath ?? ''}:${lineNumber}`)}
                    onMemoryChange={(next) =>
                      updateQaMemory(`standalone:${activePath ?? ''}:${lineNumber}`, next)
                    }
                    onLocateInChat={codeTrailOverlay.onLocateInChat}
                    onOpenProjectFile={codeTrailOverlay.onOpenProjectFile}
                    onHeightChange={(height) => reportZoneHeight(zoneId, height)}
                  />
                </div>
              )
            },
          )
        : null}

      {!isRetainedLoading
        ? activeFileDraftComments.map((comment) => {
            const layout = zoneLayouts[`comment:${comment.id}`]
            if (!layout?.visible) return null
            return (
              <div
                key={comment.id}
                style={{
                  top: layout.top,
                  paddingLeft: cardInsetLeft,
                  paddingRight: cardInsetRight,
                }}
                className="pointer-events-none absolute inset-x-0 z-15"
              >
                <CodeReviewInlineCommentCard
                  comment={comment}
                  onDelete={canComment ? onRemoveCommentDraft : undefined}
                />
              </div>
            )
          })
        : null}

      {inlineComposer &&
      inlineComposer.path === activePath &&
      zoneLayouts['composer:active']?.visible ? (
        <div
          style={{
            top: zoneLayouts['composer:active'].top,
            paddingLeft: cardInsetLeft,
            paddingRight: cardInsetRight,
          }}
          className="pointer-events-none absolute inset-x-0 z-20"
        >
          <CodeReviewInlineCommentComposer
            startLine={inlineComposer.startLine}
            endLine={inlineComposer.endLine}
            trailStepMeta={inlineComposer.trailStepMeta}
            value={inlineComposer.draftBody}
            openNonce={inlineComposer.openNonce}
            submitting={inlineComposer.submitting}
            error={inlineComposer.error}
            onChange={onComposerDraftChange}
            onSave={onSaveInlineComment}
            onCancel={onCancelInlineComposer}
          />
        </div>
      ) : null}
    </div>
  )
}
