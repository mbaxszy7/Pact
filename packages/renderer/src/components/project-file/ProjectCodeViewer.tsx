import { MessageCirclePlus } from 'lucide-react'
import * as monaco from 'monaco-editor/editor/editor.api.js'
// oxlint-disable-next-line import/no-unassigned-import -- Monaco's find widget (Cmd/Ctrl+F) is registered via side-effect import.
import 'monaco-editor/editor/contrib/find/browser/findController.js'
// oxlint-disable-next-line import/no-unassigned-import -- Monaco's icon font and glyph rules are stylesheet side effects.
import 'monaco-editor/features/codicon/register.js'
// Vite's `?worker` transform supplies these default constructors at bundle time.
// oxlint-disable-next-line import/default
import EditorWorker from 'monaco-editor/editor/editor.worker.js?worker'
import {
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'

import { IPC_TRAFFIC_UNIT, MAX_COMMENT_QUOTE_LENGTH } from '@pact/contracts'
import { measureMonacoWorkerMessage } from '@pact/shared/logical-ipc-traffic'

import { useKeybinding } from '../../app/keybindings/KeybindingsProvider'
import { readActiveCodeFontMetrics } from '../../app/useAppearanceSettings'
import { useI18n } from '../../i18n/LocaleProvider'
import {
  computeCodeLineNumbersMinChars,
  resolveFileLocation,
  type FileLocation,
} from './file-location'
import {
  getActiveJsonWorkerLease,
  loadProjectFileLanguage,
  type ProjectFileLanguageSupport,
} from './project-file-language-loader'

// Leave room for Monaco's 16px folding icons as well as its 11px diff signs.
const CODE_DECORATION_WIDTH = 20
const DIFF_DECORATION_WIDTH = 26
// Bounded LRU model pool: <= 16 ITextModels per code viewer, <= 8 pairs (16 models) per diff viewer.
const MAX_POOLED_MODELS = 16
const MAX_POOLED_DIFF_ENTRIES = Math.floor(MAX_POOLED_MODELS / 2)

interface CodeCommentRange {
  startLine: number
  startColumn: number
  endLine: number
  endColumn: number
}

export interface CodeCommentSelection extends CodeCommentRange {
  quote: string
}

export interface RenderedViewerTarget {
  path: string
  contentHash: string
  beforeContentHash?: string | undefined
}

export interface DiffHunkState {
  readonly currentIndex: number
  readonly total: number
  readonly currentLine?: number | undefined
}

export interface ProjectDiffViewerHandle {
  goToHunk: (direction: -1 | 1) => void
}

interface ProjectCodeViewerProps {
  path: string
  content: string
  contentHash?: string | undefined
  language: string
  location?: FileLocation | undefined
  openRequest?: unknown
  suppressAutoScroll?: boolean | undefined
  wordWrap?: boolean | undefined
  enableCodeIntelligence?: boolean | undefined
  activeCommentRange?: CodeCommentRange | undefined
  onCreateComment?: ((selection: CodeCommentSelection) => void) | undefined
  onCursorPositionChange?: ((position: { line: number; column: number }) => void) | undefined
  onRenderedTargetChange?: ((mounted: RenderedViewerTarget | undefined) => void) | undefined
  onEditorReady?: ((editor: monaco.editor.IStandaloneCodeEditor | undefined) => void) | undefined
  overlay?: ReactNode | undefined
}

interface ProjectDiffViewerProps {
  path: string
  before: string
  after: string
  beforeContentHash?: string | undefined
  afterContentHash?: string | undefined
  language: string
  location?: FileLocation | undefined
  openRequest?: unknown
  suppressAutoScroll?: boolean | undefined
  refreshToken?: number | undefined
  renderSideBySide?: boolean | undefined
  wordWrap?: boolean | undefined
  enableCodeIntelligence?: boolean | undefined
  ignoreWhitespace?: boolean | undefined
  hideUnchangedRegions?: boolean | undefined
  viewerRef?: React.RefObject<ProjectDiffViewerHandle | null> | undefined
  onHunkStateChange?: ((state: DiffHunkState) => void) | undefined
  onLineChanges?: ((changes: readonly monaco.editor.ILineChange[]) => void) | undefined
  onCreateComment?: ((selection: CodeCommentSelection) => void) | undefined
  onCursorPositionChange?: ((position: { line: number; column: number }) => void) | undefined
  onRenderedTargetChange?: ((mounted: RenderedViewerTarget | undefined) => void) | undefined
  onDiffEditorReady?:
    | ((diffEditor: monaco.editor.IStandaloneDiffEditor | undefined) => void)
    | undefined
  overlay?: ReactNode | undefined
}

interface CodeSelectionAction {
  targetKey: string
  left: number
  top: number
  range: monaco.IRange
  tooLarge: boolean
}

interface MountedCodeModel {
  model: monaco.editor.ITextModel
  path: string
  content: string
  contentHash: string
  language: string
  targetKey: string
}

interface MountedDiffModel {
  modified: monaco.editor.ITextModel
  path: string
  before: string
  after: string
  beforeContentHash: string
  afterContentHash: string
  language: string
  targetKey: string
}

interface PooledCodeEntry {
  model: monaco.editor.ITextModel
  viewState: monaco.editor.ICodeEditorViewState | null
  content: string
  language: string
}

interface PooledDiffEntry {
  original: monaco.editor.ITextModel
  modified: monaco.editor.ITextModel
  viewState: monaco.editor.IDiffEditorViewState | null
  before: string
  after: string
  language: string
}

const loadedBasicLanguages = new Set<string>(['plaintext'])
const activeWorkers = new Set<Worker>()

interface CodeTargetProps {
  path: string
  content: string
  contentHash: string
  language: string
  targetKey: string
  onCreateComment?: ((selection: CodeCommentSelection) => void) | undefined
}

interface DiffTargetProps {
  path: string
  before: string
  after: string
  beforeContentHash: string
  afterContentHash: string
  language: string
  targetKey: string
  onCreateComment?: ((selection: CodeCommentSelection) => void) | undefined
}

function isCodeModelAligned(
  editor: monaco.editor.IStandaloneCodeEditor | undefined,
  mounted: MountedCodeModel | undefined,
  target: CodeTargetProps,
): boolean {
  return Boolean(
    editor &&
    mounted &&
    mounted.model === editor.getModel() &&
    mounted.path === target.path &&
    mounted.content === target.content &&
    mounted.contentHash === target.contentHash &&
    mounted.targetKey === target.targetKey,
  )
}

function isDiffModelAligned(
  diffEditor: monaco.editor.IStandaloneDiffEditor | undefined,
  mounted: MountedDiffModel | undefined,
  target: DiffTargetProps,
): boolean {
  return Boolean(
    diffEditor &&
    mounted &&
    mounted.modified === diffEditor.getModel()?.modified &&
    mounted.path === target.path &&
    mounted.before === target.before &&
    mounted.after === target.after &&
    mounted.beforeContentHash === target.beforeContentHash &&
    mounted.afterContentHash === target.afterContentHash &&
    mounted.targetKey === target.targetKey,
  )
}

function disposeDetachedJsonCodeModels(
  pool: Map<string, PooledCodeEntry>,
  activeModel: monaco.editor.ITextModel | undefined,
): void {
  for (const [entryKey, entry] of pool.entries()) {
    if (entry.language === 'json' && entry.model !== activeModel) {
      pool.delete(entryKey)
      entry.model.dispose()
    }
  }
}

function disposeDetachedJsonDiffModels(
  pool: Map<string, PooledDiffEntry>,
  activeOriginal: monaco.editor.ITextModel | undefined,
  activeModified: monaco.editor.ITextModel | undefined,
): void {
  for (const [entryKey, entry] of pool.entries()) {
    if (
      entry.language === 'json' &&
      entry.original !== activeOriginal &&
      entry.modified !== activeModified
    ) {
      pool.delete(entryKey)
      entry.original.dispose()
      entry.modified.dispose()
    }
  }
}
let workerEnvLeases = 0
let previousMonacoEnvironment: unknown
let installedMonacoEnvironment:
  | { getWorker: (_moduleId: string, label: string) => Worker }
  | undefined
let themesDefined = false

function normalizeModelPath(path: string): string {
  const cleaned = path.replace(/\\/gu, '/').replace(/^\/+/u, '')
  return cleaned || 'untitled'
}

function sanitizeAuthority(rawId: string): string {
  const cleaned = rawId.toLowerCase().replace(/[^a-z0-9-]/gu, '')
  return cleaned || 'viewer'
}

function computeSelectionAction(
  host: HTMLElement,
  editor: monaco.editor.ICodeEditor,
  model: monaco.editor.ITextModel,
  targetKey: string,
): CodeSelectionAction | undefined {
  const selection = editor.getSelection()
  if (!selection || selection.isEmpty()) return undefined
  const position = editor.getScrolledVisiblePosition(selection.getEndPosition())
  if (!position) return undefined
  const editorDom = editor.getDomNode()
  const hostRect = host.getBoundingClientRect()
  const editorRect = editorDom?.getBoundingClientRect()
  const offsetLeft = editorRect ? editorRect.left - hostRect.left : 0
  const offsetTop = editorRect ? editorRect.top - hostRect.top : 0
  const actionWidth = 128
  const actionHeight = 32
  const gap = 8
  const centeredLeft = offsetLeft + position.left - actionWidth / 2
  const preferredTop = offsetTop + position.top - actionHeight - gap
  return {
    targetKey,
    left: Math.max(gap, Math.min(centeredLeft, host.clientWidth - actionWidth - gap)),
    top: Math.max(
      gap,
      Math.min(
        preferredTop >= gap ? preferredTop : offsetTop + position.top + position.height + gap,
        host.clientHeight - actionHeight - gap,
      ),
    ),
    range: selection,
    tooLarge:
      model.getValueLengthInRange(selection, monaco.editor.EndOfLinePreference.LF) >
      MAX_COMMENT_QUOTE_LENGTH,
  }
}

function matchesCommentRange(
  range: monaco.IRange,
  activeCommentRange: CodeCommentRange | undefined,
): boolean {
  if (!activeCommentRange) return false
  return (
    range.startLineNumber === activeCommentRange.startLine &&
    range.startColumn === activeCommentRange.startColumn &&
    range.endLineNumber === activeCommentRange.endLine &&
    range.endColumn === activeCommentRange.endColumn
  )
}

function runProgrammaticSelection(
  programmaticRef: { current: boolean },
  armedRef: { current: boolean },
  clearSelectionAction: () => void,
  action: () => void,
): void {
  const wasProgrammatic = programmaticRef.current
  programmaticRef.current = true
  armedRef.current = false
  clearSelectionAction()
  try {
    action()
  } finally {
    programmaticRef.current = wasProgrammatic
  }
}

const VIEWER_LOADING_FALLBACK_DELAY_MS = 140

function useDelayedBusyFallback(
  busy: boolean,
  delayMs = VIEWER_LOADING_FALLBACK_DELAY_MS,
): boolean {
  const [elapsed, setElapsed] = useState(false)
  if (!busy && elapsed) {
    setElapsed(false)
  }
  useEffect(() => {
    if (!busy) return undefined
    const timer = window.setTimeout(() => setElapsed(true), delayMs)
    return () => {
      window.clearTimeout(timer)
    }
  }, [busy, delayMs])
  return busy && elapsed
}

export function ProjectCodeViewer({
  path,
  content,
  contentHash,
  language,
  location,
  openRequest,
  suppressAutoScroll = false,
  wordWrap = false,
  enableCodeIntelligence = false,
  activeCommentRange,
  onCreateComment,
  onCursorPositionChange,
  onRenderedTargetChange,
  onEditorReady,
  overlay,
}: ProjectCodeViewerProps): React.JSX.Element {
  const { t } = useI18n()
  const tRef = useRef(t)
  const authority = sanitizeAuthority(useId())
  const normalizedPath = normalizeModelPath(path)
  const normalizedHash = contentHash ?? ''
  const targetKey = JSON.stringify([normalizedPath, language, normalizedHash, content.length])
  const hostRef = useRef<HTMLDivElement>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | undefined>(undefined)
  const mountedModelRef = useRef<MountedCodeModel | undefined>(undefined)
  const targetPropsRef = useRef({
    path: normalizedPath,
    content,
    contentHash: normalizedHash,
    language,
    targetKey,
    onCreateComment,
  })
  const onRenderedTargetChangeRef = useRef(onRenderedTargetChange)
  const onEditorReadyRef = useRef(onEditorReady)
  const onCursorPositionChangeRef = useRef(onCursorPositionChange)
  const enableCodeIntelligenceRef = useRef(enableCodeIntelligence)
  const poolRef = useRef(new Map<string, PooledCodeEntry>())
  const activeKeyRef = useRef<string | undefined>(undefined)
  const modelVersionRef = useRef(0)
  const jsonSupportRef = useRef<ProjectFileLanguageSupport | undefined>(undefined)
  const decorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | undefined>(undefined)
  const locationRef = useRef(location)
  const hadLocationRef = useRef(Boolean(location))
  const openRequestRef = useRef<unknown>(openRequest)
  const lastHandledOpenRequestRef = useRef<unknown>(undefined)
  const suppressAutoScrollRef = useRef(suppressAutoScroll)
  const programmaticSelectionRef = useRef(false)
  const selectionActionArmedRef = useRef(false)
  const [selectionAction, setSelectionAction] = useState<CodeSelectionAction | undefined>()
  const [ready, setReady] = useState(false)
  const showLoadingFallback = useDelayedBusyFallback(!ready)
  const [loadError, setLoadError] = useState<Error | undefined>()

  useLayoutEffect(() => {
    tRef.current = t
    suppressAutoScrollRef.current = suppressAutoScroll
    targetPropsRef.current = {
      path: normalizedPath,
      content,
      contentHash: normalizedHash,
      language,
      targetKey,
      onCreateComment,
    }
    onRenderedTargetChangeRef.current = onRenderedTargetChange
    onEditorReadyRef.current = onEditorReady
    onCursorPositionChangeRef.current = onCursorPositionChange
    enableCodeIntelligenceRef.current = enableCodeIntelligence
  }, [
    content,
    enableCodeIntelligence,
    language,
    normalizedHash,
    normalizedPath,
    onCreateComment,
    onCursorPositionChange,
    onEditorReady,
    onRenderedTargetChange,
    suppressAutoScroll,
    t,
    targetKey,
  ])

  useEffect(() => {
    const isNewOpenRequest =
      openRequest !== undefined && openRequest !== lastHandledOpenRequestRef.current
    const clearedLocation = hadLocationRef.current && location === undefined
    locationRef.current = location
    openRequestRef.current = openRequest
    const editor = editorRef.current
    const mounted = mountedModelRef.current
    if (!editor || !mounted || !isCodeModelAligned(editor, mounted, targetPropsRef.current)) return
    const wasSameOpenRequest = !isNewOpenRequest && hadLocationRef.current && Boolean(location)
    lastHandledOpenRequestRef.current = openRequest
    hadLocationRef.current = Boolean(location)
    if (wasSameOpenRequest) return
    if (location) {
      runProgrammaticSelection(
        programmaticSelectionRef,
        selectionActionArmedRef,
        () => setSelectionAction(undefined),
        () => revealFileLocation(editor, mounted.model, location, decorationsRef),
      )
    } else if (isNewOpenRequest || clearedLocation) {
      const activeKey = activeKeyRef.current
      if (activeKey) {
        const entry = poolRef.current.get(activeKey)
        if (entry) entry.viewState = null
      }
      decorationsRef.current?.clear()
      decorationsRef.current = undefined
      if (!suppressAutoScrollRef.current) {
        runProgrammaticSelection(
          programmaticSelectionRef,
          selectionActionArmedRef,
          () => setSelectionAction(undefined),
          () => {
            editor.setSelection(new monaco.Selection(1, 1, 1, 1))
            editor.setScrollTop(0)
            editor.setScrollLeft(0)
          },
        )
      }
    } else {
      revealFileLocation(editor, mounted.model, undefined, decorationsRef)
    }
  }, [location, openRequest])

  // Persistent Monaco instance: mount once, dispose only on unmount.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return undefined
    const workerEnv = acquireWorkerEnvironment()
    let editor: monaco.editor.IStandaloneCodeEditor | undefined
    let selectionListener: monaco.IDisposable | undefined
    let scrollListener: monaco.IDisposable | undefined
    let layoutListener: monaco.IDisposable | undefined
    let commentAction: monaco.IDisposable | undefined
    let themeObserver: MutationObserver | undefined
    let systemTheme: MediaQueryList | undefined
    let disposed = false
    const syncAppearance = (): void => {
      monaco.editor.setTheme(activeTheme())
      editor?.updateOptions(readActiveCodeFontMetrics())
    }
    const pool = poolRef.current
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      themeObserver?.disconnect()
      systemTheme?.removeEventListener('change', syncAppearance)
      selectionListener?.dispose()
      scrollListener?.dispose()
      layoutListener?.dispose()
      commentAction?.dispose()
      decorationsRef.current?.clear()
      decorationsRef.current = undefined
      editorRef.current = undefined
      mountedModelRef.current = undefined
      activeKeyRef.current = undefined
      onEditorReadyRef.current?.(undefined)
      onRenderedTargetChangeRef.current?.(undefined)
      if (editor) {
        editor.setModel(null)
        editor.dispose()
      }
      for (const entry of pool.values()) entry.model.dispose()
      pool.clear()
      releaseJsonSupport(jsonSupportRef)
      workerEnv.release()
    }
    try {
      definePactThemes()
      const currentEditor = monaco.editor.create(host, {
        model: null,
        readOnly: true,
        domReadOnly: true,
        automaticLayout: true,
        fixedOverflowWidgets: true,
        ariaLabel: tRef.current('file.code_viewer.aria_default'),
        accessibilitySupport: 'auto',
        contextmenu: true,
        folding: true,
        glyphMargin: false,
        lineDecorationsWidth: CODE_DECORATION_WIDTH,
        lineNumbersMinChars: computeCodeLineNumbersMinChars(1),
        minimap: { enabled: false },
        overviewRulerBorder: false,
        overviewRulerLanes: 0,
        padding: { top: 12, bottom: 12 },
        renderLineHighlight: 'none',
        roundedSelection: false,
        scrollBeyondLastLine: false,
        smoothScrolling: true,
        stickyScroll: enableCodeIntelligenceRef.current
          ? { enabled: true, maxLineCount: 4 }
          : { enabled: false },
        hover: enableCodeIntelligenceRef.current
          ? { enabled: 'on', delay: 220, sticky: true }
          : { enabled: 'off' },
        ...(enableCodeIntelligenceRef.current
          ? {
              gotoLocation: {
                multiple: 'peek' as const,
                multipleDefinitions: 'peek' as const,
                multipleTypeDefinitions: 'peek' as const,
                multipleImplementations: 'peek' as const,
                multipleReferences: 'peek' as const,
              },
            }
          : {}),
        links: false,
        occurrencesHighlight: enableCodeIntelligenceRef.current ? 'singleFile' : 'off',
        wordWrap: 'on',
        wrappingIndent: 'indent',
        fontFamily:
          "'Google Sans Code Variable', 'Google Sans Code', 'SFMono-Regular', Consolas, monospace",
        ...readActiveCodeFontMetrics(),
        scrollbar: {
          horizontalScrollbarSize: 12,
          verticalScrollbarSize: 12,
          useShadows: false,
        },
        theme: activeTheme(),
      })
      editor = currentEditor
      editorRef.current = currentEditor
      onEditorReadyRef.current?.(currentEditor)
      const syncSelectionAction = (allowArm: boolean): void => {
        if (programmaticSelectionRef.current) {
          selectionActionArmedRef.current = false
          setSelectionAction(undefined)
          return
        }
        const mounted = mountedModelRef.current
        const target = targetPropsRef.current
        if (
          !mounted ||
          !target.onCreateComment ||
          !isCodeModelAligned(currentEditor, mounted, target)
        ) {
          selectionActionArmedRef.current = false
          setSelectionAction(undefined)
          return
        }
        const selection = currentEditor.getSelection()
        if (!selection || selection.isEmpty()) {
          selectionActionArmedRef.current = false
          setSelectionAction(undefined)
          return
        }
        if (allowArm) {
          selectionActionArmedRef.current = true
        } else if (!selectionActionArmedRef.current) {
          return
        }
        setSelectionAction(
          computeSelectionAction(host, currentEditor, mounted.model, target.targetKey),
        )
      }
      selectionListener = currentEditor.onDidChangeCursorSelection(() => {
        if (!programmaticSelectionRef.current) {
          decorationsRef.current?.clear()
          decorationsRef.current = undefined
        }
        const pos = currentEditor.getPosition()
        if (pos) {
          onCursorPositionChangeRef.current?.({ line: pos.lineNumber, column: pos.column })
        }
        syncSelectionAction(true)
      })
      scrollListener = currentEditor.onDidScrollChange(() => syncSelectionAction(false))
      layoutListener = currentEditor.onDidLayoutChange(() => syncSelectionAction(false))
      commentAction = currentEditor.addAction({
        id: 'pact.create-file-comment',
        label: tRef.current('file.comment.action_label'),
        contextMenuGroupId: 'navigation',
        run: () => {
          const target = targetPropsRef.current
          const mounted = mountedModelRef.current
          if (
            !target.onCreateComment ||
            !mounted ||
            !isCodeModelAligned(currentEditor, mounted, target)
          )
            return
          const selection = currentEditor.getSelection()
          if (!selection || selection.isEmpty()) return
          selectionActionArmedRef.current = false
          setSelectionAction(undefined)
          emitSelectionComment(mounted.model, selection, target.onCreateComment)
        },
      })
      systemTheme = window.matchMedia('(prefers-color-scheme: dark)')
      themeObserver = new MutationObserver(syncAppearance)
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-text-size'],
      })
      systemTheme.addEventListener('change', syncAppearance)
    } catch (error) {
      dispose()
      const err = error instanceof Error ? error : new Error(String(error))
      queueMicrotask(() => setLoadError(err))
    }
    return dispose
  }, [])

  // Swap pooled ITextModel + saved IEditorViewState across path/content/language changes without recreating Monaco.
  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return undefined
    let cancelled = false
    const key = normalizedPath
    selectionActionArmedRef.current = false
    setSelectionAction(undefined)

    const applyModel = (usePlaintextFallback: boolean): void => {
      if (cancelled || editorRef.current !== editor) return
      const effectiveLanguage = usePlaintextFallback ? 'plaintext' : language
      const pool = poolRef.current
      const prevKey = activeKeyRef.current
      if (prevKey && prevKey !== key) {
        const prevEntry = pool.get(prevKey)
        if (prevEntry) prevEntry.viewState = editor.saveViewState()
      }

      selectionActionArmedRef.current = false
      setSelectionAction(undefined)
      decorationsRef.current?.clear()
      decorationsRef.current = undefined

      let entry = pool.get(key)
      let contentChanged = false
      let staleModelToDispose: monaco.editor.ITextModel | undefined
      if (entry) {
        if (entry.content !== content && (entry.language === 'json' || language === 'json')) {
          // Never call setValue() on JSON models: recreate cleanly so Monaco's 500ms LSP timer is never armed.
          pool.delete(key)
          staleModelToDispose = entry.model
          entry = undefined
          contentChanged = true
        } else {
          // Refresh LRU recency.
          pool.delete(key)
          pool.set(key, entry)
          if (entry.content !== content) {
            entry.model.setValue(content)
            entry.content = content
            entry.viewState = null
            contentChanged = true
          }
          if (entry.language !== effectiveLanguage) {
            monaco.editor.setModelLanguage(entry.model, effectiveLanguage)
            entry.language = effectiveLanguage
          }
        }
      }
      if (!entry) {
        const uri = monaco.Uri.from({
          scheme: 'pact-project-file',
          authority,
          path: `/${key}`,
          ...(staleModelToDispose || language === 'json'
            ? { query: `v=${++modelVersionRef.current}` }
            : {}),
        })
        const existing = monaco.editor.getModel(uri)
        if (existing && existing !== staleModelToDispose) existing.dispose()
        const model = monaco.editor.createModel(content, effectiveLanguage, uri)
        entry = { model, viewState: null, content, language: effectiveLanguage }
        pool.set(key, entry)
      }

      if (editor.getModel() !== entry.model) {
        editor.setModel(entry.model)
      }
      staleModelToDispose?.dispose()
      mountedModelRef.current = {
        model: entry.model,
        path: key,
        content,
        contentHash: normalizedHash,
        language: effectiveLanguage,
        targetKey,
      }
      activeKeyRef.current = key
      const hasCustomLineNumbers = typeof editor.getRawOptions?.().lineNumbers === 'function'
      editor.updateOptions({
        ariaLabel: tRef.current('file.code_viewer.aria_file', { path }),
        ...(hasCustomLineNumbers
          ? {}
          : { lineNumbersMinChars: computeCodeLineNumbersMinChars(entry.model.getLineCount()) }),
      })

      // Evict after attaching the active model so the evicted model is never attached to the editor.
      while (pool.size > MAX_POOLED_MODELS) {
        const oldestKey = pool.keys().next().value
        if (oldestKey === undefined || oldestKey === key) break
        const evicted = pool.get(oldestKey)
        pool.delete(oldestKey)
        evicted?.model.dispose()
      }

      const isExplicitUnanchoredOpen =
        locationRef.current === undefined &&
        openRequestRef.current !== undefined &&
        openRequestRef.current !== lastHandledOpenRequestRef.current
      lastHandledOpenRequestRef.current = openRequestRef.current
      hadLocationRef.current = Boolean(locationRef.current)

      if (locationRef.current) {
        runProgrammaticSelection(
          programmaticSelectionRef,
          selectionActionArmedRef,
          () => setSelectionAction(undefined),
          () => revealFileLocation(editor, entry.model, locationRef.current, decorationsRef),
        )
      } else if (isExplicitUnanchoredOpen) {
        entry.viewState = null
        runProgrammaticSelection(
          programmaticSelectionRef,
          selectionActionArmedRef,
          () => setSelectionAction(undefined),
          () => {
            editor.setSelection(new monaco.Selection(1, 1, 1, 1))
            editor.setScrollTop(0)
            editor.setScrollLeft(0)
          },
        )
      } else if (entry.viewState && !contentChanged) {
        const savedViewState = entry.viewState
        runProgrammaticSelection(
          programmaticSelectionRef,
          selectionActionArmedRef,
          () => setSelectionAction(undefined),
          () => editor.restoreViewState(savedViewState),
        )
      } else if (prevKey !== key || contentChanged) {
        runProgrammaticSelection(
          programmaticSelectionRef,
          selectionActionArmedRef,
          () => setSelectionAction(undefined),
          () => {
            editor.setSelection(new monaco.Selection(1, 1, 1, 1))
            editor.setScrollTop(0)
            editor.setScrollLeft(0)
          },
        )
      }

      onRenderedTargetChangeRef.current?.({
        path: normalizedPath,
        contentHash: normalizedHash,
      })
      setReady(true)
    }

    const upgradeLanguage = (): void => {
      if (cancelled || editorRef.current !== editor) return
      const mounted = mountedModelRef.current
      if (!mounted || mounted.targetKey !== targetKey) return
      const entry = poolRef.current.get(key)
      if (!entry || entry.model !== mounted.model) return
      if (entry.language !== language) {
        monaco.editor.setModelLanguage(entry.model, language)
        entry.language = language
      }
      mountedModelRef.current = { ...mounted, language }
    }

    if (language === 'json') {
      if (jsonSupportRef.current) {
        applyModel(false)
      } else {
        applyModel(true)
        const loadJson = async (): Promise<void> => {
          const support = await acquireJsonLanguageSupport()
          if (cancelled || editorRef.current !== editor) {
            support?.release()
            return
          }
          if (support) {
            releaseJsonSupport(jsonSupportRef)
            jsonSupportRef.current = support
          }
          upgradeLanguage()
        }
        void loadJson().catch((error: unknown) => {
          if (!cancelled) {
            onRenderedTargetChangeRef.current?.(undefined)
            setLoadError(error instanceof Error ? error : new Error(String(error)))
          }
        })
      }
    } else {
      const languageReady = loadedBasicLanguages.has(language)
      applyModel(!languageReady)
      disposeDetachedJsonCodeModels(poolRef.current, mountedModelRef.current?.model)
      releaseJsonSupport(jsonSupportRef)
      if (!languageReady) {
        const loadLang = async (): Promise<void> => {
          await loadProjectFileLanguage(language)
          loadedBasicLanguages.add(language)
          if (cancelled || editorRef.current !== editor) return
          upgradeLanguage()
        }
        void loadLang().catch((error: unknown) => {
          if (!cancelled) {
            onRenderedTargetChangeRef.current?.(undefined)
            setLoadError(error instanceof Error ? error : new Error(String(error)))
          }
        })
      }
    }

    return () => {
      cancelled = true
    }
  }, [authority, content, language, normalizedHash, normalizedPath, path, targetKey])

  useEffect(() => {
    editorRef.current?.updateOptions({ wordWrap: wordWrap ? 'on' : 'off' })
  }, [wordWrap])

  useEffect(() => {
    editorRef.current?.updateOptions({ ariaLabel: t('file.code_viewer.aria_file', { path }) })
  }, [path, t])

  useKeybinding(
    'diff.addComment',
    ({ event }) => {
      const host = hostRef.current
      if (!host) return false
      const targetNode = event.target instanceof Node ? event.target : null
      if (targetNode && !host.contains(targetNode)) return false
      const currentEditor = editorRef.current
      const target = targetPropsRef.current
      const mounted = mountedModelRef.current
      if (
        !currentEditor ||
        !target.onCreateComment ||
        !mounted ||
        !isCodeModelAligned(currentEditor, mounted, target)
      ) {
        return false
      }
      const selection = currentEditor.getSelection()
      if (!selection || selection.isEmpty()) return false
      selectionActionArmedRef.current = false
      setSelectionAction(undefined)
      emitSelectionComment(mounted.model, selection, target.onCreateComment)
      return true
    },
    {
      enabled: Boolean(onCreateComment),
      priority: 25,
      scopeRef: hostRef,
      modalPolicy: 'search-exceptions',
    },
  )

  if (loadError) throw loadError

  return (
    <div className="relative h-full min-h-0 w-full">
      <div ref={hostRef} className="h-full min-h-0 w-full" />
      {overlay}
      {showLoadingFallback ? (
        <span
          className="absolute inset-0 grid place-items-center text-caption text-secondary"
          aria-busy="true"
        >
          {t('file.code_viewer.loading')}
        </span>
      ) : null}
      <SelectionCommentPill
        selectionAction={
          onCreateComment &&
          selectionAction?.targetKey === targetKey &&
          !matchesCommentRange(selectionAction.range, activeCommentRange)
            ? selectionAction
            : undefined
        }
        onCommit={(range) => {
          selectionActionArmedRef.current = false
          const mounted = mountedModelRef.current
          const target = targetPropsRef.current
          if (
            mounted &&
            target.onCreateComment &&
            selectionAction?.targetKey === target.targetKey &&
            isCodeModelAligned(editorRef.current, mounted, target)
          ) {
            emitSelectionComment(mounted.model, range, target.onCreateComment)
          }
          setSelectionAction(undefined)
        }}
      />
    </div>
  )
}

function hunkAnchorLine(change: monaco.editor.ILineChange): number {
  return Math.max(1, change.modifiedStartLineNumber)
}

function resolveHunkIndexForLine(
  changes: readonly monaco.editor.ILineChange[],
  lineNumber: number,
): number {
  if (changes.length === 0) return -1
  let best = 0
  for (let index = 0; index < changes.length; index += 1) {
    const change = changes[index]!
    const start = hunkAnchorLine(change)
    const end = Math.max(start, change.modifiedEndLineNumber)
    if (lineNumber >= start && lineNumber <= end) return index
    if (start <= lineNumber) best = index
  }
  return best
}

export function ProjectDiffViewer({
  path,
  before,
  after,
  beforeContentHash,
  afterContentHash,
  language,
  location,
  openRequest,
  suppressAutoScroll = false,
  refreshToken,
  renderSideBySide = true,
  wordWrap = false,
  enableCodeIntelligence = false,
  ignoreWhitespace = false,
  hideUnchangedRegions = false,
  viewerRef,
  onHunkStateChange,
  onLineChanges,
  onCreateComment,
  onCursorPositionChange,
  onRenderedTargetChange,
  onDiffEditorReady,
  overlay,
}: ProjectDiffViewerProps): React.JSX.Element {
  const { t } = useI18n()
  const tRef = useRef(t)
  const authority = sanitizeAuthority(useId())
  const normalizedPath = normalizeModelPath(path)
  const normalizedBeforeHash = beforeContentHash ?? ''
  const normalizedHash = afterContentHash ?? ''
  const targetKey = JSON.stringify([
    normalizedPath,
    language,
    normalizedBeforeHash,
    normalizedHash,
    before.length,
    after.length,
  ])
  const hostRef = useRef<HTMLDivElement>(null)
  const diffEditorRef = useRef<monaco.editor.IStandaloneDiffEditor | undefined>(undefined)
  const mountedModelRef = useRef<MountedDiffModel | undefined>(undefined)
  const targetPropsRef = useRef({
    path: normalizedPath,
    before,
    after,
    beforeContentHash: normalizedBeforeHash,
    afterContentHash: normalizedHash,
    language,
    targetKey,
    onCreateComment,
  })
  const forceVirtualizedSplit =
    !renderSideBySide &&
    before.length > 0 &&
    after.length <= Math.floor(before.length / 2) &&
    (before.length > 200_000 || before.split('\n').length > 5_000)
  const effectiveRenderSideBySide = renderSideBySide || forceVirtualizedSplit

  const diffOptionsRef = useRef({
    renderSideBySide: effectiveRenderSideBySide,
    forceVirtualizedSplit,
    wordWrap,
    ignoreWhitespace,
    hideUnchangedRegions,
  })
  const onRenderedTargetChangeRef = useRef(onRenderedTargetChange)
  const onHunkStateChangeRef = useRef(onHunkStateChange)
  const onLineChangesRef = useRef(onLineChanges)
  const onDiffEditorReadyRef = useRef(onDiffEditorReady)
  const onCursorPositionChangeRef = useRef(onCursorPositionChange)
  const enableCodeIntelligenceRef = useRef(enableCodeIntelligence)
  const goToHunkRef = useRef<((direction: -1 | 1) => void) | undefined>(undefined)
  const poolRef = useRef(new Map<string, PooledDiffEntry>())
  const activeKeyRef = useRef<string | undefined>(undefined)
  const pendingJumpTargetKeyRef = useRef<string | undefined>(undefined)
  const lineChangesRef = useRef<monaco.editor.ILineChange[]>([])
  const activeHunkIndexRef = useRef(-1)
  const lastPublishedHunkRef = useRef<DiffHunkState>({ currentIndex: -1, total: 0 })
  const publishHunkStateRef = useRef<((currentIndex: number, total: number) => void) | undefined>(
    undefined,
  )
  const modelVersionRef = useRef(0)
  const jsonSupportRef = useRef<ProjectFileLanguageSupport | undefined>(undefined)
  const locationDecorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | undefined>(
    undefined,
  )
  const locationRef = useRef(location)
  const openRequestRef = useRef(openRequest)
  const lastHandledLocationOpenRef = useRef<unknown>(undefined)
  const suppressAutoScrollRef = useRef(suppressAutoScroll)
  const programmaticSelectionRef = useRef(false)
  const selectionActionArmedRef = useRef(false)
  const [selectionAction, setSelectionAction] = useState<CodeSelectionAction | undefined>()
  const [ready, setReady] = useState(false)
  const showLoadingFallback = useDelayedBusyFallback(!ready)
  const [loadError, setLoadError] = useState<Error | undefined>()
  const [timedOut, setTimedOut] = useState(false)

  useImperativeHandle(
    viewerRef,
    () => ({
      goToHunk: (direction: -1 | 1) => {
        goToHunkRef.current?.(direction)
      },
    }),
    [],
  )

  useLayoutEffect(() => {
    tRef.current = t
    locationRef.current = location
    openRequestRef.current = openRequest
    suppressAutoScrollRef.current = suppressAutoScroll
    targetPropsRef.current = {
      path: normalizedPath,
      before,
      after,
      beforeContentHash: normalizedBeforeHash,
      afterContentHash: normalizedHash,
      language,
      targetKey,
      onCreateComment,
    }
    diffOptionsRef.current = {
      renderSideBySide: effectiveRenderSideBySide,
      forceVirtualizedSplit,
      wordWrap,
      ignoreWhitespace,
      hideUnchangedRegions,
    }
    onRenderedTargetChangeRef.current = onRenderedTargetChange
    onHunkStateChangeRef.current = onHunkStateChange
    onLineChangesRef.current = onLineChanges
    onDiffEditorReadyRef.current = onDiffEditorReady
    onCursorPositionChangeRef.current = onCursorPositionChange
    enableCodeIntelligenceRef.current = enableCodeIntelligence
  }, [
    after,
    before,
    enableCodeIntelligence,
    hideUnchangedRegions,
    ignoreWhitespace,
    language,
    normalizedBeforeHash,
    normalizedHash,
    normalizedPath,
    onCreateComment,
    onCursorPositionChange,
    onDiffEditorReady,
    onHunkStateChange,
    onLineChanges,
    onRenderedTargetChange,
    openRequest,
    location,
    suppressAutoScroll,
    effectiveRenderSideBySide,
    forceVirtualizedSplit,
    t,
    targetKey,
    wordWrap,
  ])

  // Persistent Monaco DiffEditor: mount once, dispose only on unmount.
  useEffect(() => {
    const host = hostRef.current
    if (!host) return undefined
    const workerEnv = acquireWorkerEnvironment()
    let diffEditor: monaco.editor.IStandaloneDiffEditor | undefined
    let diffUpdateListener: monaco.IDisposable | undefined
    let cursorListener: monaco.IDisposable | undefined
    let selectionListener: monaco.IDisposable | undefined
    let scrollListener: monaco.IDisposable | undefined
    let layoutListener: monaco.IDisposable | undefined
    let commentAction: monaco.IDisposable | undefined
    let nextHunkAction: monaco.IDisposable | undefined
    let prevHunkAction: monaco.IDisposable | undefined
    let originalNextHunkAction: monaco.IDisposable | undefined
    let originalPrevHunkAction: monaco.IDisposable | undefined
    let themeObserver: MutationObserver | undefined
    let systemTheme: MediaQueryList | undefined
    let disposed = false
    const syncDiffAppearance = (): void => {
      monaco.editor.setTheme(activeTheme())
      const metrics = readActiveCodeFontMetrics()
      diffEditor?.getOriginalEditor().updateOptions(metrics)
      diffEditor?.getModifiedEditor().updateOptions(metrics)
    }
    const pool = poolRef.current
    const publishHunkState = (currentIndex: number, total: number): void => {
      activeHunkIndexRef.current = currentIndex
      const activeChange =
        currentIndex >= 0 ? lineChangesRef.current[currentIndex] : lineChangesRef.current[0]
      const currentLine =
        activeChange && activeChange.modifiedStartLineNumber > 0
          ? activeChange.modifiedStartLineNumber
          : undefined
      const prev = lastPublishedHunkRef.current
      if (
        prev.currentIndex === currentIndex &&
        prev.total === total &&
        prev.currentLine === currentLine
      ) {
        return
      }
      const next: DiffHunkState = {
        currentIndex,
        total,
        ...(currentLine !== undefined ? { currentLine } : {}),
      }
      lastPublishedHunkRef.current = next
      onHunkStateChangeRef.current?.(next)
    }
    publishHunkStateRef.current = publishHunkState
    const dispose = (): void => {
      if (disposed) return
      disposed = true
      themeObserver?.disconnect()
      systemTheme?.removeEventListener('change', syncDiffAppearance)
      diffUpdateListener?.dispose()
      cursorListener?.dispose()
      selectionListener?.dispose()
      scrollListener?.dispose()
      layoutListener?.dispose()
      commentAction?.dispose()
      nextHunkAction?.dispose()
      prevHunkAction?.dispose()
      originalNextHunkAction?.dispose()
      originalPrevHunkAction?.dispose()
      goToHunkRef.current = undefined
      publishHunkStateRef.current = undefined
      diffEditorRef.current = undefined
      mountedModelRef.current = undefined
      activeKeyRef.current = undefined
      pendingJumpTargetKeyRef.current = undefined
      lineChangesRef.current = []
      publishHunkState(-1, 0)
      onLineChangesRef.current?.([])
      onDiffEditorReadyRef.current?.(undefined)
      onRenderedTargetChangeRef.current?.(undefined)
      locationDecorationsRef.current?.clear()
      locationDecorationsRef.current = undefined
      if (diffEditor) {
        diffEditor.setModel(null)
        diffEditor.dispose()
      }
      for (const entry of pool.values()) {
        entry.original.dispose()
        entry.modified.dispose()
      }
      pool.clear()
      releaseJsonSupport(jsonSupportRef)
      workerEnv.release()
    }
    try {
      definePactThemes()
      const initialOptions = diffOptionsRef.current
      const currentEditor = monaco.editor.createDiffEditor(host, {
        readOnly: true,
        domReadOnly: true,
        originalEditable: false,
        automaticLayout: true,
        ariaLabel: tRef.current('diff.viewer.aria_default'),
        accessibilitySupport: 'auto',
        renderSideBySide: initialOptions.renderSideBySide,
        useInlineViewWhenSpaceIsLimited:
          initialOptions.renderSideBySide && !initialOptions.forceVirtualizedSplit,
        renderSideBySideInlineBreakpoint: 560,
        fixedOverflowWidgets: true,
        maxComputationTime: 2_000,
        diffAlgorithm: 'advanced',
        renderOverviewRuler: true,
        renderMarginRevertIcon: false,
        ignoreTrimWhitespace: initialOptions.ignoreWhitespace,
        hideUnchangedRegions: {
          enabled: initialOptions.hideUnchangedRegions,
          revealLineCount: 4,
          minimumLineCount: 8,
          contextLineCount: 3,
        },
        minimap: { enabled: false },
        overviewRulerBorder: false,
        overviewRulerLanes: 2,
        lineNumbersMinChars: computeCodeLineNumbersMinChars(1),
        lineDecorationsWidth: DIFF_DECORATION_WIDTH,
        glyphMargin: false,
        scrollBeyondLastLine: false,
        smoothScrolling: true,
        stickyScroll: enableCodeIntelligenceRef.current
          ? { enabled: true, maxLineCount: 4 }
          : { enabled: false },
        hover: enableCodeIntelligenceRef.current
          ? { enabled: 'on', delay: 220, sticky: true }
          : { enabled: 'off' },
        ...(enableCodeIntelligenceRef.current
          ? {
              gotoLocation: {
                multiple: 'peek' as const,
                multipleDefinitions: 'peek' as const,
                multipleTypeDefinitions: 'peek' as const,
                multipleImplementations: 'peek' as const,
                multipleReferences: 'peek' as const,
              },
            }
          : {}),
        links: false,
        occurrencesHighlight: enableCodeIntelligenceRef.current ? 'singleFile' : 'off',
        wordWrap: initialOptions.wordWrap ? 'on' : 'off',
        diffWordWrap: initialOptions.wordWrap ? 'on' : 'off',
        fontFamily:
          "'Google Sans Code Variable', 'Google Sans Code', 'SFMono-Regular', Consolas, monospace",
        ...readActiveCodeFontMetrics(),
        padding: { top: 12, bottom: 12 },
        scrollbar: { horizontalScrollbarSize: 12, verticalScrollbarSize: 12, useShadows: false },
        theme: activeTheme(),
      })
      diffEditor = currentEditor
      diffEditorRef.current = currentEditor
      onDiffEditorReadyRef.current?.(currentEditor)
      const originalEditor = currentEditor.getOriginalEditor()
      const modifiedEditor = currentEditor.getModifiedEditor()
      const goToHunk = (direction: -1 | 1): void => {
        if (disposed) return
        const changes = lineChangesRef.current
        if (changes.length === 0) return
        const nextIndex =
          activeHunkIndexRef.current < 0
            ? direction > 0
              ? 0
              : changes.length - 1
            : (activeHunkIndexRef.current + direction + changes.length) % changes.length
        const targetLine = hunkAnchorLine(changes[nextIndex]!)
        publishHunkState(nextIndex, changes.length)
        runProgrammaticSelection(
          programmaticSelectionRef,
          selectionActionArmedRef,
          () => setSelectionAction(undefined),
          () => {
            modifiedEditor.setPosition({ lineNumber: targetLine, column: 1 })
            modifiedEditor.revealLineInCenter(targetLine, monaco.editor.ScrollType.Smooth)
          },
        )
      }
      goToHunkRef.current = goToHunk
      diffUpdateListener = currentEditor.onDidUpdateDiff(() => {
        if (disposed) return
        const changes = currentEditor.getLineChanges()
        setTimedOut(changes === null)
        const nextChanges = changes ?? []
        lineChangesRef.current = nextChanges
        const mounted = mountedModelRef.current
        const target = targetPropsRef.current
        if (!mounted || !isDiffModelAligned(currentEditor, mounted, target)) return
        onLineChangesRef.current?.(nextChanges)
        if (pendingJumpTargetKeyRef.current === target.targetKey) {
          pendingJumpTargetKeyRef.current = undefined
          if (nextChanges.length > 0) {
            const firstLine = hunkAnchorLine(nextChanges[0]!)
            publishHunkState(0, nextChanges.length)
            if (!suppressAutoScrollRef.current) {
              runProgrammaticSelection(
                programmaticSelectionRef,
                selectionActionArmedRef,
                () => setSelectionAction(undefined),
                () => {
                  modifiedEditor.setPosition({ lineNumber: firstLine, column: 1 })
                  modifiedEditor.revealLineInCenterIfOutsideViewport(
                    firstLine,
                    monaco.editor.ScrollType.Immediate,
                  )
                },
              )
            }
            return
          }
          publishHunkState(-1, 0)
          return
        }
        if (nextChanges.length === 0) {
          publishHunkState(-1, 0)
          return
        }
        const cursorLine = modifiedEditor.getPosition()?.lineNumber ?? 1
        publishHunkState(resolveHunkIndexForLine(nextChanges, cursorLine), nextChanges.length)
      })
      cursorListener = modifiedEditor.onDidChangeCursorPosition((event) => {
        if (disposed || lineChangesRef.current.length === 0) return
        const nextIndex = resolveHunkIndexForLine(lineChangesRef.current, event.position.lineNumber)
        if (nextIndex !== activeHunkIndexRef.current) {
          publishHunkState(nextIndex, lineChangesRef.current.length)
        }
      })
      const nextHunkDescriptor: monaco.editor.IActionDescriptor = {
        id: 'pact.diff-next-change',
        label: tRef.current('diff.viewer.next_change'),
        run: () => goToHunk(1),
      }
      const prevHunkDescriptor: monaco.editor.IActionDescriptor = {
        id: 'pact.diff-previous-change',
        label: tRef.current('diff.viewer.prev_change'),
        run: () => goToHunk(-1),
      }
      nextHunkAction = modifiedEditor.addAction(nextHunkDescriptor)
      prevHunkAction = modifiedEditor.addAction(prevHunkDescriptor)
      originalNextHunkAction = originalEditor.addAction(nextHunkDescriptor)
      originalPrevHunkAction = originalEditor.addAction(prevHunkDescriptor)
      const syncSelectionAction = (allowArm: boolean): void => {
        if (programmaticSelectionRef.current) {
          selectionActionArmedRef.current = false
          setSelectionAction(undefined)
          return
        }
        const mounted = mountedModelRef.current
        const target = targetPropsRef.current
        if (
          !mounted ||
          !target.onCreateComment ||
          !isDiffModelAligned(currentEditor, mounted, target)
        ) {
          selectionActionArmedRef.current = false
          setSelectionAction(undefined)
          return
        }
        const selection = modifiedEditor.getSelection()
        if (!selection || selection.isEmpty()) {
          selectionActionArmedRef.current = false
          setSelectionAction(undefined)
          return
        }
        if (allowArm) {
          selectionActionArmedRef.current = true
        } else if (!selectionActionArmedRef.current) {
          return
        }
        setSelectionAction(
          computeSelectionAction(host, modifiedEditor, mounted.modified, target.targetKey),
        )
      }
      selectionListener = modifiedEditor.onDidChangeCursorSelection(() => {
        if (!programmaticSelectionRef.current) {
          locationDecorationsRef.current?.clear()
          locationDecorationsRef.current = undefined
        }
        const pos = modifiedEditor.getPosition()
        if (pos) {
          onCursorPositionChangeRef.current?.({ line: pos.lineNumber, column: pos.column })
        }
        syncSelectionAction(true)
      })
      scrollListener = modifiedEditor.onDidScrollChange(() => syncSelectionAction(false))
      layoutListener = modifiedEditor.onDidLayoutChange(() => syncSelectionAction(false))
      commentAction = modifiedEditor.addAction({
        id: 'pact.create-diff-comment',
        label: tRef.current('file.comment.action_label'),
        contextMenuGroupId: 'navigation',
        run: () => {
          const target = targetPropsRef.current
          const mounted = mountedModelRef.current
          if (
            !target.onCreateComment ||
            !mounted ||
            !isDiffModelAligned(currentEditor, mounted, target)
          )
            return
          const selection = modifiedEditor.getSelection()
          if (!selection || selection.isEmpty()) return
          selectionActionArmedRef.current = false
          setSelectionAction(undefined)
          emitSelectionComment(mounted.modified, selection, target.onCreateComment)
        },
      })
      systemTheme = window.matchMedia('(prefers-color-scheme: dark)')
      themeObserver = new MutationObserver(syncDiffAppearance)
      themeObserver.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ['data-theme', 'data-text-size'],
      })
      systemTheme.addEventListener('change', syncDiffAppearance)
    } catch (error) {
      dispose()
      const err = error instanceof Error ? error : new Error(String(error))
      queueMicrotask(() => setLoadError(err))
    }
    return dispose
  }, [])

  // Swap pooled original/modified ITextModels + viewState across path/content/language changes without recreating Monaco.
  useEffect(() => {
    const diffEditor = diffEditorRef.current
    if (!diffEditor) return undefined
    let cancelled = false
    const key = normalizedPath
    selectionActionArmedRef.current = false
    setSelectionAction(undefined)

    const applyModels = (usePlaintextFallback: boolean): void => {
      if (cancelled || diffEditorRef.current !== diffEditor) return
      const effectiveLanguage = usePlaintextFallback ? 'plaintext' : language
      const pool = poolRef.current
      const prevKey = activeKeyRef.current
      if (prevKey && prevKey !== key) {
        const prevEntry = pool.get(prevKey)
        if (prevEntry) prevEntry.viewState = diffEditor.saveViewState()
      }

      selectionActionArmedRef.current = false
      setSelectionAction(undefined)
      setTimedOut(false)

      let entry = pool.get(key)
      let contentChanged = false
      let stalePairToDispose:
        | { original: monaco.editor.ITextModel; modified: monaco.editor.ITextModel }
        | undefined
      if (entry) {
        const pairChanged = entry.before !== before || entry.after !== after
        if (pairChanged && (entry.language === 'json' || language === 'json')) {
          // Never call setValue() on JSON models: recreate cleanly so Monaco's 500ms LSP timer is never armed.
          pool.delete(key)
          stalePairToDispose = { original: entry.original, modified: entry.modified }
          entry = undefined
          contentChanged = true
        } else {
          pool.delete(key)
          pool.set(key, entry)
          if (entry.before !== before) {
            entry.original.setValue(before)
            entry.before = before
            entry.viewState = null
            contentChanged = true
          }
          if (entry.after !== after) {
            entry.modified.setValue(after)
            entry.after = after
            entry.viewState = null
            contentChanged = true
          }
          if (entry.language !== effectiveLanguage) {
            monaco.editor.setModelLanguage(entry.original, effectiveLanguage)
            monaco.editor.setModelLanguage(entry.modified, effectiveLanguage)
            entry.language = effectiveLanguage
          }
        }
      }
      if (!entry) {
        const query =
          stalePairToDispose || language === 'json'
            ? { query: `v=${++modelVersionRef.current}` }
            : {}
        const beforeUri = monaco.Uri.from({
          scheme: 'pact-saved-before',
          authority,
          path: `/${key}`,
          ...query,
        })
        const afterUri = monaco.Uri.from({
          scheme: 'pact-saved-after',
          authority,
          path: `/${key}`,
          ...query,
        })
        const existingBefore = monaco.editor.getModel(beforeUri)
        if (existingBefore && existingBefore !== stalePairToDispose?.original) {
          existingBefore.dispose()
        }
        const existingAfter = monaco.editor.getModel(afterUri)
        if (existingAfter && existingAfter !== stalePairToDispose?.modified) {
          existingAfter.dispose()
        }
        const original = monaco.editor.createModel(before, effectiveLanguage, beforeUri)
        const modified = monaco.editor.createModel(after, effectiveLanguage, afterUri)
        entry = { original, modified, viewState: null, before, after, language: effectiveLanguage }
        pool.set(key, entry)
      }

      const willRestoreViewState = Boolean(entry.viewState && !contentChanged)
      const isFreshOrChanged = !willRestoreViewState && (prevKey !== key || contentChanged)
      if (prevKey !== key || contentChanged) {
        lineChangesRef.current = []
        publishHunkStateRef.current?.(-1, 0)
      }
      mountedModelRef.current = {
        modified: entry.modified,
        path: key,
        before,
        after,
        beforeContentHash: normalizedBeforeHash,
        afterContentHash: normalizedHash,
        language: effectiveLanguage,
        targetKey,
      }
      activeKeyRef.current = key
      pendingJumpTargetKeyRef.current =
        isFreshOrChanged && !suppressAutoScrollRef.current ? targetKey : undefined

      const currentModel = diffEditor.getModel()
      if (
        !currentModel ||
        currentModel.original !== entry.original ||
        currentModel.modified !== entry.modified
      ) {
        runProgrammaticSelection(
          programmaticSelectionRef,
          selectionActionArmedRef,
          () => setSelectionAction(undefined),
          () => diffEditor.setModel({ original: entry.original, modified: entry.modified }),
        )
      }
      stalePairToDispose?.original.dispose()
      stalePairToDispose?.modified.dispose()

      const diffLineCount = Math.max(entry.original.getLineCount(), entry.modified.getLineCount())
      const diffMinChars = computeCodeLineNumbersMinChars(diffLineCount)
      const modifiedHasCustomLineNumbers =
        typeof diffEditor.getModifiedEditor().getRawOptions?.().lineNumbers === 'function'
      if (modifiedHasCustomLineNumbers) {
        diffEditor.getOriginalEditor().updateOptions?.({ lineNumbersMinChars: diffMinChars })
      } else {
        diffEditor.updateOptions({ lineNumbersMinChars: diffMinChars })
      }

      // Evict after attaching the active pair so we never dispose currently attached models.
      while (pool.size > MAX_POOLED_DIFF_ENTRIES) {
        const oldestKey = pool.keys().next().value
        if (oldestKey === undefined || oldestKey === key) break
        const evicted = pool.get(oldestKey)
        pool.delete(oldestKey)
        if (evicted) {
          evicted.original.dispose()
          evicted.modified.dispose()
        }
      }

      if (willRestoreViewState && entry.viewState) {
        const savedViewState = entry.viewState
        runProgrammaticSelection(
          programmaticSelectionRef,
          selectionActionArmedRef,
          () => setSelectionAction(undefined),
          () => diffEditor.restoreViewState(savedViewState),
        )
        const restoredChanges = diffEditor.getLineChanges()
        if (restoredChanges !== null) {
          lineChangesRef.current = restoredChanges
          onLineChangesRef.current?.(restoredChanges)
          if (restoredChanges.length === 0) {
            publishHunkStateRef.current?.(-1, 0)
          } else {
            const cursorLine = diffEditor.getModifiedEditor().getPosition()?.lineNumber ?? 1
            publishHunkStateRef.current?.(
              resolveHunkIndexForLine(restoredChanges, cursorLine),
              restoredChanges.length,
            )
          }
        }
      } else if (isFreshOrChanged && pendingJumpTargetKeyRef.current === targetKey) {
        diffEditor.getOriginalEditor().setScrollTop(0)
        diffEditor.getOriginalEditor().setScrollLeft(0)
        diffEditor.getModifiedEditor().setScrollTop(0)
        diffEditor.getModifiedEditor().setScrollLeft(0)
      }

      if (locationRef.current && openRequestRef.current !== lastHandledLocationOpenRef.current) {
        const pendingLocation = locationRef.current
        lastHandledLocationOpenRef.current = openRequestRef.current
        pendingJumpTargetKeyRef.current = undefined
        runProgrammaticSelection(
          programmaticSelectionRef,
          selectionActionArmedRef,
          () => setSelectionAction(undefined),
          () =>
            revealFileLocation(
              diffEditor.getModifiedEditor(),
              entry.modified,
              pendingLocation,
              locationDecorationsRef,
            ),
        )
      }

      onRenderedTargetChangeRef.current?.({
        path: normalizedPath,
        contentHash: normalizedHash,
        ...(beforeContentHash ? { beforeContentHash } : {}),
      })
      setReady(true)
    }

    const upgradeLanguage = (): void => {
      if (cancelled || diffEditorRef.current !== diffEditor) return
      const mounted = mountedModelRef.current
      if (!mounted || mounted.targetKey !== targetKey) return
      const entry = poolRef.current.get(key)
      if (!entry || entry.modified !== mounted.modified) return
      if (entry.language !== language) {
        monaco.editor.setModelLanguage(entry.original, language)
        monaco.editor.setModelLanguage(entry.modified, language)
        entry.language = language
      }
      mountedModelRef.current = { ...mounted, language }
    }

    if (language === 'json') {
      if (jsonSupportRef.current) {
        applyModels(false)
      } else {
        applyModels(true)
        const loadJson = async (): Promise<void> => {
          const support = await acquireJsonLanguageSupport()
          if (cancelled || diffEditorRef.current !== diffEditor) {
            support?.release()
            return
          }
          if (support) {
            releaseJsonSupport(jsonSupportRef)
            jsonSupportRef.current = support
          }
          upgradeLanguage()
        }
        void loadJson().catch((error: unknown) => {
          if (!cancelled) {
            onRenderedTargetChangeRef.current?.(undefined)
            setLoadError(error instanceof Error ? error : new Error(String(error)))
          }
        })
      }
    } else {
      const languageReady = loadedBasicLanguages.has(language)
      applyModels(!languageReady)
      const activeDiffModels = diffEditor.getModel()
      disposeDetachedJsonDiffModels(
        poolRef.current,
        activeDiffModels?.original,
        activeDiffModels?.modified,
      )
      releaseJsonSupport(jsonSupportRef)
      if (!languageReady) {
        const loadLang = async (): Promise<void> => {
          await loadProjectFileLanguage(language)
          loadedBasicLanguages.add(language)
          if (cancelled || diffEditorRef.current !== diffEditor) return
          upgradeLanguage()
        }
        void loadLang().catch((error: unknown) => {
          if (!cancelled) {
            onRenderedTargetChangeRef.current?.(undefined)
            setLoadError(error instanceof Error ? error : new Error(String(error)))
          }
        })
      }
    }

    return () => {
      cancelled = true
    }
  }, [
    after,
    authority,
    before,
    beforeContentHash,
    language,
    normalizedBeforeHash,
    normalizedHash,
    normalizedPath,
    targetKey,
  ])

  useEffect(() => {
    const diffEditor = diffEditorRef.current
    const mounted = mountedModelRef.current
    if (
      !diffEditor ||
      !mounted ||
      !isDiffModelAligned(diffEditor, mounted, targetPropsRef.current)
    ) {
      return
    }
    const modifiedEditor = diffEditor.getModifiedEditor()
    if (location && openRequest !== lastHandledLocationOpenRef.current) {
      lastHandledLocationOpenRef.current = openRequest
      pendingJumpTargetKeyRef.current = undefined
      runProgrammaticSelection(
        programmaticSelectionRef,
        selectionActionArmedRef,
        () => setSelectionAction(undefined),
        () =>
          revealFileLocation(modifiedEditor, mounted.modified, location, locationDecorationsRef),
      )
    } else if (!location) {
      locationDecorationsRef.current?.clear()
      locationDecorationsRef.current = undefined
    }
  }, [location, openRequest])

  // Re-emit aligned Monaco diff state on consumer refresh when model content/hashes did not change.
  useEffect(() => {
    if (refreshToken === undefined) return
    const diffEditor = diffEditorRef.current
    const mounted = mountedModelRef.current
    if (
      !diffEditor ||
      !mounted ||
      !isDiffModelAligned(diffEditor, mounted, targetPropsRef.current)
    ) {
      return
    }
    const changes = diffEditor.getLineChanges()
    if (changes === null) return
    lineChangesRef.current = changes
    onLineChangesRef.current?.(changes)
    if (changes.length === 0) {
      publishHunkStateRef.current?.(-1, 0)
    } else {
      const cursorLine = diffEditor.getModifiedEditor().getPosition()?.lineNumber ?? 1
      publishHunkStateRef.current?.(resolveHunkIndexForLine(changes, cursorLine), changes.length)
    }
  }, [refreshToken])

  useEffect(() => {
    diffEditorRef.current?.updateOptions({
      ariaLabel: t('diff.viewer.aria_default'),
      renderSideBySide: effectiveRenderSideBySide,
      useInlineViewWhenSpaceIsLimited: effectiveRenderSideBySide && !forceVirtualizedSplit,
      wordWrap: wordWrap ? 'on' : 'off',
      diffWordWrap: wordWrap ? 'on' : 'off',
      ignoreTrimWhitespace: ignoreWhitespace,
      hideUnchangedRegions: {
        enabled: hideUnchangedRegions,
        revealLineCount: 4,
        minimumLineCount: 8,
        contextLineCount: 3,
      },
    })
  }, [
    effectiveRenderSideBySide,
    forceVirtualizedSplit,
    hideUnchangedRegions,
    ignoreWhitespace,
    t,
    wordWrap,
  ])

  useKeybinding(
    'diff.addComment',
    ({ event }) => {
      const host = hostRef.current
      if (!host) return false
      const targetNode = event.target instanceof Node ? event.target : null
      if (targetNode && !host.contains(targetNode)) return false
      const currentEditor = diffEditorRef.current
      const target = targetPropsRef.current
      const mounted = mountedModelRef.current
      if (
        !currentEditor ||
        !target.onCreateComment ||
        !mounted ||
        !isDiffModelAligned(currentEditor, mounted, target)
      ) {
        return false
      }
      const modifiedEditor = currentEditor.getModifiedEditor()
      if (!modifiedEditor.hasTextFocus()) return false
      const selection = modifiedEditor.getSelection()
      if (!selection || selection.isEmpty()) return false
      selectionActionArmedRef.current = false
      setSelectionAction(undefined)
      emitSelectionComment(mounted.modified, selection, target.onCreateComment)
      return true
    },
    {
      enabled: Boolean(onCreateComment),
      priority: 25,
      scopeRef: hostRef,
      modalPolicy: 'search-exceptions',
    },
  )

  if (loadError) throw loadError

  return (
    <div className="relative flex h-full min-h-0 w-full flex-col">
      {timedOut ? (
        <output className="shrink-0 border-b border-border px-3 py-2 text-caption text-secondary">
          {t('diff.viewer.timeout')}
        </output>
      ) : null}
      <div className="relative min-h-0 w-full flex-1">
        <div ref={hostRef} className="h-full w-full" />
        {overlay}
      </div>
      {showLoadingFallback ? (
        <span
          className="absolute inset-0 grid place-items-center text-caption text-secondary"
          aria-busy="true"
        >
          {t('diff.viewer.loading')}
        </span>
      ) : null}
      <SelectionCommentPill
        selectionAction={
          onCreateComment && selectionAction?.targetKey === targetKey ? selectionAction : undefined
        }
        onCommit={(range) => {
          const mounted = mountedModelRef.current
          const target = targetPropsRef.current
          if (
            mounted &&
            target.onCreateComment &&
            selectionAction?.targetKey === target.targetKey &&
            isDiffModelAligned(diffEditorRef.current, mounted, target)
          ) {
            emitSelectionComment(mounted.modified, range, target.onCreateComment)
          }
          selectionActionArmedRef.current = false
          setSelectionAction(undefined)
        }}
      />
    </div>
  )
}

function SelectionCommentPill({
  selectionAction,
  onCommit,
}: {
  selectionAction: CodeSelectionAction | undefined
  onCommit: (range: monaco.IRange) => void
}): React.JSX.Element | null {
  const { formatters, t } = useI18n()
  if (!selectionAction) return null
  if (selectionAction.tooLarge) {
    return (
      <output
        className="absolute z-20 rounded-xl border border-border bg-surface-raised px-2.5 py-1.5 text-caption text-secondary shadow-popover"
        style={{ left: selectionAction.left, top: selectionAction.top }}
      >
        {t('file.comment.selection_too_large', {
          max: formatters.formatNumber(MAX_COMMENT_QUOTE_LENGTH),
        })}
      </output>
    )
  }
  return (
    <button
      className="pact-pressable absolute z-20 inline-flex h-8 w-32 cursor-pointer items-center justify-center gap-1.5 whitespace-nowrap rounded-xl bg-surface-inverse px-2.5 text-caption font-medium text-inverse shadow-popover transition-[filter] duration-150 ease-out-pact hover:brightness-95 active:brightness-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
      type="button"
      style={{ left: selectionAction.left, top: selectionAction.top }}
      aria-label={t('file.comment.add_aria')}
      title={t('file.comment.add_aria')}
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => onCommit(selectionAction.range)}
    >
      <MessageCirclePlus aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
      {t('file.comment.add')}
    </button>
  )
}

function emitSelectionComment(
  model: monaco.editor.ITextModel,
  range: monaco.IRange,
  onCreateComment: (selection: CodeCommentSelection) => void,
): void {
  if (
    model.getValueLengthInRange(range, monaco.editor.EndOfLinePreference.LF) >
    MAX_COMMENT_QUOTE_LENGTH
  )
    return
  const quote = model.getValueInRange(range, monaco.editor.EndOfLinePreference.LF)
  if (!quote) return
  onCreateComment({
    startLine: range.startLineNumber,
    startColumn: range.startColumn,
    endLine: range.endLineNumber,
    endColumn: range.endColumn,
    quote,
  })
}

async function acquireJsonLanguageSupport(): Promise<ProjectFileLanguageSupport | undefined> {
  return loadProjectFileLanguage('json')
}

function releaseJsonSupport(ref: { current: ProjectFileLanguageSupport | undefined }): void {
  const current = ref.current
  if (!current) return
  ref.current = undefined
  current.release()
}

function acquireWorkerEnvironment(): { release: () => void } {
  if (workerEnvLeases === 0) {
    previousMonacoEnvironment = Reflect.get(self, 'MonacoEnvironment')
    installedMonacoEnvironment = {
      getWorker(_moduleId: string, label: string): Worker {
        let worker: Worker
        if (label === 'json') {
          const jsonWorkerLease = getActiveJsonWorkerLease()
          if (!jsonWorkerLease) {
            throw new Error('JSON language support closed.')
          }
          worker = jsonWorkerLease.createWorker()
        } else {
          worker = new EditorWorker()
        }
        activeWorkers.add(worker)
        const observe = window.pact.observeMonacoWorkerTraffic
        let removeObservation: (() => void) | undefined
        if (observe) {
          observe({ type: 'created', unit: IPC_TRAFFIC_UNIT })
          const receive = (event: MessageEvent<unknown>): void =>
            observe({
              type: 'message',
              unit: IPC_TRAFFIC_UNIT,
              category: 'monaco-renderer.reply',
              measurement: measureMonacoWorkerMessage(event.data),
            })
          const error = (): void => observe({ type: 'transport-error', unit: IPC_TRAFFIC_UNIT })
          worker.addEventListener('message', receive)
          worker.addEventListener('messageerror', error)
          worker.addEventListener('error', error)
          const post: unknown = Reflect.get(worker, 'postMessage')
          if (typeof post !== 'function') throw new Error('The browser Worker has no transport.')
          worker.postMessage = function (
            this: Worker,
            ...args: [message: unknown, options?: Transferable[] | StructuredSerializeOptions]
          ): void {
            if (this !== worker) return Reflect.apply(post, this, args)
            const measurement = measureMonacoWorkerMessage(args[0])
            try {
              Reflect.apply(post, worker, args)
              observe({
                type: 'message',
                unit: IPC_TRAFFIC_UNIT,
                category: 'renderer-monaco.request',
                measurement,
              })
            } catch (failure) {
              error()
              throw failure
            }
          }
          removeObservation = () => {
            worker.removeEventListener('message', receive)
            worker.removeEventListener('messageerror', error)
            worker.removeEventListener('error', error)
            observe({ type: 'termination-requested', unit: IPC_TRAFFIC_UNIT })
          }
        }
        const terminate = worker.terminate.bind(worker)
        worker.terminate = () => {
          if (activeWorkers.delete(worker)) {
            terminate()
            removeObservation?.()
          }
        }
        return worker
      },
    }
    Reflect.set(self, 'MonacoEnvironment', installedMonacoEnvironment)
  }
  workerEnvLeases += 1
  let released = false
  return {
    release: () => {
      if (released) return
      released = true
      workerEnvLeases -= 1
      if (workerEnvLeases === 0) {
        for (const worker of activeWorkers) worker.terminate()
        activeWorkers.clear()
        if (Reflect.get(self, 'MonacoEnvironment') === installedMonacoEnvironment) {
          Reflect.set(self, 'MonacoEnvironment', previousMonacoEnvironment)
        }
        installedMonacoEnvironment = undefined
      }
    },
  }
}

function revealFileLocation(
  editor: monaco.editor.IStandaloneCodeEditor,
  model: monaco.editor.ITextModel,
  location: FileLocation | undefined,
  decorations: { current: monaco.editor.IEditorDecorationsCollection | undefined },
): void {
  decorations.current?.clear()
  decorations.current = undefined
  const resolved = resolveFileLocation(location, model.getLineCount(), (lineNumber) =>
    model.getLineMaxColumn(lineNumber),
  )
  if (!resolved) return
  const range = new monaco.Range(
    resolved.lineStart,
    resolved.startColumn,
    resolved.lineEnd,
    resolved.endColumn,
  )
  if (!range.isEmpty()) {
    decorations.current = editor.createDecorationsCollection([
      { range, options: { className: 'pact-monaco-linked-range' } },
    ])
  }
  editor.setSelection(
    new monaco.Selection(
      range.startLineNumber,
      range.startColumn,
      range.startLineNumber,
      range.startColumn,
    ),
  )
  editor.revealRangeInCenter(range, monaco.editor.ScrollType.Immediate)
}

function activeTheme(): 'pact-light' | 'pact-dark' {
  const selectedTheme = document.documentElement.dataset.theme
  if (selectedTheme === 'dark') return 'pact-dark'
  if (selectedTheme === 'light') return 'pact-light'
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'pact-dark' : 'pact-light'
}

function definePactThemes(): void {
  if (themesDefined) return
  themesDefined = true
  monaco.editor.defineTheme('pact-light', {
    base: 'vs',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#FFFFFF',
      'editor.foreground': '#12161F',
      'editorLineNumber.foreground': '#636C7C',
      'editorLineNumber.activeForeground': '#12161F',
      'editor.selectionBackground': '#0069E02E',
      'editor.inactiveSelectionBackground': '#0069E018',
      'editorCursor.foreground': '#0069E0',
      'editorIndentGuide.background1': '#0F172A14',
      'diffEditor.insertedLineBackground': '#E5F8ED',
      'diffEditor.removedLineBackground': '#FFF0EE',
      'diffEditor.insertedTextBackground': '#16883F22',
      'diffEditor.removedTextBackground': '#B4231822',
      'diffEditorOverview.insertedForeground': '#16883F99',
      'diffEditorOverview.removedForeground': '#B4231899',
      'scrollbar.shadow': '#00000000',
      'scrollbarSlider.background': '#64748B42',
      'scrollbarSlider.hoverBackground': '#47556970',
      'scrollbarSlider.activeBackground': '#33415594',
      'peekView.border': '#C5D3E6',
      'peekViewTitle.background': '#F5F8FD',
      'peekViewTitleLabel.foreground': '#0A0D12',
      'peekViewTitleDescription.foreground': '#64748B',
      'peekViewEditor.background': '#FFFFFF',
      'peekViewEditorGutter.background': '#FAFBFD',
      'peekViewEditor.matchHighlightBackground': '#0069E01C',
      'peekViewEditor.matchHighlightBorder': '#0069E04D',
      'peekViewResult.background': '#F3F7FC',
      'peekViewResult.fileForeground': '#0A0D12',
      'peekViewResult.lineForeground': '#475569',
      'peekViewResult.matchHighlightBackground': '#0069E020',
      'peekViewResult.selectionBackground': '#0069E018',
      'peekViewResult.selectionForeground': '#0A0D12',
    },
  })
  monaco.editor.defineTheme('pact-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#171A21',
      'editor.foreground': '#EEF2F7',
      'editorLineNumber.foreground': '#8794A8',
      'editorLineNumber.activeForeground': '#EEF2F7',
      'editor.selectionBackground': '#67B1FF47',
      'editor.inactiveSelectionBackground': '#67B1FF22',
      'editorCursor.foreground': '#67B1FF',
      'editorIndentGuide.background1': '#F1F5F914',
      'diffEditor.insertedLineBackground': '#17392B',
      'diffEditor.removedLineBackground': '#402421',
      'diffEditor.insertedTextBackground': '#5EE58A24',
      'diffEditor.removedTextBackground': '#FF8A8024',
      'diffEditorOverview.insertedForeground': '#5EE58A99',
      'diffEditorOverview.removedForeground': '#FF8A8099',
      'scrollbar.shadow': '#00000000',
      'scrollbarSlider.background': '#94A3B83D',
      'scrollbarSlider.hoverBackground': '#BACADE66',
      'scrollbarSlider.activeBackground': '#CBD5E18A',
      'peekView.border': '#2F4256',
      'peekViewTitle.background': '#182330',
      'peekViewTitleLabel.foreground': '#F2F7FB',
      'peekViewTitleDescription.foreground': '#8FA0B5',
      'peekViewEditor.background': '#141D26',
      'peekViewEditorGutter.background': '#141D26',
      'peekViewEditor.matchHighlightBackground': '#67B1FF26',
      'peekViewEditor.matchHighlightBorder': '#67B1FF59',
      'peekViewResult.background': '#17222E',
      'peekViewResult.fileForeground': '#F2F7FB',
      'peekViewResult.lineForeground': '#A1ADBF',
      'peekViewResult.matchHighlightBackground': '#67B1FF2E',
      'peekViewResult.selectionBackground': '#67B1FF22',
      'peekViewResult.selectionForeground': '#F2F7FB',
    },
  })
}
