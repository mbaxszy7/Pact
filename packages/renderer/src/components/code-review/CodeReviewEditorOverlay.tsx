import { Check, MessageSquarePlus, Plus, RotateCcw } from 'lucide-react'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import type {
  AnchoredComment,
  CodeTrail,
  CodeTrailStep,
  CodeTrailThreadItem,
  WorkspaceFileChange,
  WorkspaceReviewDecision,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import {
  CodeReviewInlineCommentCard,
  CodeReviewInlineCommentComposer,
} from './CodeReviewInlineComments'
import { CodeTrailCalloutCard, CodeTrailQaCollapsible } from './CodeTrailOverlayCards'
import {
  estimateInlineCommentZoneHeight,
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

export interface ActiveInlineComposerOverlayState {
  readonly path: string
  readonly sourceContentHash: string
  readonly startLine: number
  readonly endLine: number
  readonly trailId?: string | undefined
  readonly trailStepId?: string | undefined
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
    deltaDecorations?: (
      oldDecorations: string[],
      newDecorations: monaco.editor.IModelDeltaDecoration[],
    ) => string[]
  }

export interface ActiveCodeTrailOverlayData {
  readonly trail: CodeTrail
  readonly step: CodeTrailStep
  readonly stepIndex: number
  readonly isStepStale: boolean
  readonly stepThreads: readonly CodeTrailThreadItem[]
  readonly standaloneThreadsByLine: ReadonlyMap<number, readonly CodeTrailThreadItem[]>
  readonly hasOlderThreads: boolean
  readonly onSelectStep: (index: number) => void
  readonly onPrevStep: () => void
  readonly onNextStep: () => void
  readonly onExitTrail: () => void
  readonly onAskStep: () => void
  readonly onLocateInChat?: ((messageId: string) => void) | undefined
  readonly onTrailZoneVisibleChange?: ((visible: boolean) => void) | undefined
}

export interface CodeReviewEditorOverlayProps {
  readonly editor: CodeReviewOverlayEditorLike | undefined
  readonly secondaryEditor?: MonacoInteractionsEditorLike | undefined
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

  const compactHunkMode = hunks.length > MAX_INLINE_HUNK_ZONES
  const trailHeightsScopeKey = `${activePath ?? ''}:${codeTrailOverlay?.trail.trailId ?? ''}:${codeTrailOverlay?.step.stepId ?? ''}`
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
    (height: number) => reportZoneHeight('trail:active-step', height),
    [reportZoneHeight],
  )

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
    if (codeTrailOverlay && codeTrailOverlay.step.filePath === activePath) {
      specs.push({
        id: 'trail:active-step',
        afterLineNumber: codeTrailOverlay.step.endLine,
        heightInPx:
          measuredTrailHeights?.get('trail:active-step') ??
          Math.max(
            148,
            estimateInlineCommentZoneHeight(codeTrailOverlay.step.body, commentAvailableTextWidth) +
              (codeTrailOverlay.stepThreads.length > 0 ? 104 : 64),
          ),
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

  const zoneLayouts = useMonacoPlaceholderZones(editor, zoneSpecs)
  const revealedComposerNonceRef = useRef<number | undefined>(undefined)

  const trailZoneVisible = Boolean(zoneLayouts['trail:active-step']?.visible)
  useEffect(() => {
    codeTrailOverlay?.onTrailZoneVisibleChange?.(trailZoneVisible)
  }, [codeTrailOverlay, trailZoneVisible])

  // Apply Monaco line-range spotlight decoration for active Code Trail step when file is not stale,
  // re-applying cleanly on pooled `setModel()` swaps and clearing the exact model it attached to.
  const appliedSpotlightRef = useRef<{
    model: SpotlightModelLike | null
    editor: CodeReviewOverlayEditorLike | undefined
    ids: string[]
  }>({ model: null, editor: undefined, ids: [] })

  useEffect(() => {
    const clear = () => {
      const applied = appliedSpotlightRef.current
      if (applied.ids.length === 0) return
      try {
        if (applied.model && !applied.model.isDisposed?.() && applied.model.deltaDecorations) {
          applied.model.deltaDecorations(applied.ids, [])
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
        !codeTrailOverlay ||
        codeTrailOverlay.step.filePath !== activePath ||
        codeTrailOverlay.isStepStale
      ) {
        clear()
        return
      }
      clear()
      const { startLine, endLine } = codeTrailOverlay.step
      const decoration: monaco.editor.IModelDeltaDecoration = {
        range: new monaco.Range(startLine, 1, Math.max(startLine, endLine), 1),
        options: {
          isWholeLine: true,
          className: 'pact-code-trail-spotlight-line',
          linesDecorationsClassName: 'pact-code-trail-spotlight-margin',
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
  }, [activePath, codeTrailOverlay, editor, isRetainedLoading])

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
      codeTrailOverlay.step.filePath === activePath &&
      zoneLayouts['trail:active-step']?.visible ? (
        <div
          style={{
            top: zoneLayouts['trail:active-step'].top,
            paddingLeft: cardInsetLeft,
            paddingRight: cardInsetRight,
          }}
          className="pointer-events-none absolute inset-x-0 z-20"
        >
          <CodeTrailCalloutCard
            key={codeTrailOverlay.step.stepId}
            trail={codeTrailOverlay.trail}
            step={codeTrailOverlay.step}
            stepIndex={codeTrailOverlay.stepIndex}
            isStale={codeTrailOverlay.isStepStale}
            stepThreads={codeTrailOverlay.stepThreads}
            hasOlderThreads={codeTrailOverlay.hasOlderThreads}
            onSelectStep={codeTrailOverlay.onSelectStep}
            onPrevStep={codeTrailOverlay.onPrevStep}
            onNextStep={codeTrailOverlay.onNextStep}
            onExitTrail={codeTrailOverlay.onExitTrail}
            onAskHere={codeTrailOverlay.onAskStep}
            onLocateInChat={codeTrailOverlay.onLocateInChat}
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
              return (
                <div
                  key={zoneId}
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
                    onLocateInChat={codeTrailOverlay.onLocateInChat}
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
