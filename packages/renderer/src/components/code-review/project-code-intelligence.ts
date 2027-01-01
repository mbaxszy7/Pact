// oxlint-disable-next-line typescript/triple-slash-reference -- Ambient Monaco ESM contrib declarations for desktop & web typechecks.
/// <reference path="../../monaco-contrib.d.ts" />

import { ITextModelService } from 'monaco-editor/editor/common/services/resolverService.js'
// oxlint-disable-next-line import/no-unassigned-import -- Monaco read-only IDE contributions.
import 'monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js'
// oxlint-disable-next-line import/no-unassigned-import -- Monaco read-only IDE contributions.
import 'monaco-editor/editor/contrib/gotoSymbol/browser/goToCommands.js'
// oxlint-disable-next-line import/no-unassigned-import -- Monaco read-only IDE contributions.
import 'monaco-editor/editor/contrib/gotoSymbol/browser/link/goToDefinitionAtPosition.js'
// oxlint-disable-next-line import/no-unassigned-import -- Monaco read-only IDE contributions.
import 'monaco-editor/editor/standalone/browser/referenceSearch/standaloneReferenceSearch.js'
// oxlint-disable-next-line import/no-unassigned-import -- Monaco read-only IDE contributions.
import 'monaco-editor/editor/contrib/hover/browser/hoverContribution.js'
// oxlint-disable-next-line import/no-unassigned-import -- Monaco read-only IDE contributions.
import 'monaco-editor/editor/contrib/stickyScroll/browser/stickyScrollContribution.js'
// oxlint-disable-next-line import/no-unassigned-import -- Monaco read-only IDE contributions.
import 'monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter.js'
import * as monaco from 'monaco-editor/editor/editor.api.js'
import {
  StandaloneServices,
  type MonacoTextModelReference,
} from 'monaco-editor/editor/standalone/browser/standaloneServices.js'

import type { CodeRange, CodeSourceKind, CodeTarget } from '@pact/contracts'

import { readProjectFileShared } from '../../app/project-file-read-scheduler'
import { projectFileLanguage } from '../project-file/project-file-language'
import {
  loadProjectFileLanguage,
  type ProjectFileLanguageSupport,
} from '../project-file/project-file-language-loader'

export interface ActiveCodeIntelligenceBinding {
  readonly authority: string
  readonly hostKey?: string | undefined
  readonly sessionId: string
  readonly leaseId: string
  readonly relativePath: string
  readonly contentHash: string
  readonly sourceKind: CodeSourceKind
  readonly onOpenWorkspaceFile: (
    relativePath: string,
    location?: { readonly line?: number | undefined; readonly column?: number | undefined },
  ) => void
  readonly onOpenDependencyTarget: (target: {
    readonly targetId: string
    readonly displayName: string
    readonly packageLabel?: string | undefined
    readonly languageId?: string | undefined
    readonly line?: number | undefined
    readonly column?: number | undefined
  }) => void
  readonly onNavigateSameFile?: (jump: {
    readonly fromLine: number
    readonly fromColumn: number
    readonly toLine: number
    readonly toColumn: number
  }) => void
}

interface SameFileJumpCandidate {
  readonly modelUri: string
  readonly fromLine: number
  readonly fromColumn: number
  readonly targetLines: ReadonlySet<number>
  readonly at: number
}

interface PeekPoolEntry {
  readonly uriString: string
  readonly model: monaco.editor.ITextModel
  readonly languageSupport?: ProjectFileLanguageSupport | undefined
  refCount: number
  invalidated: boolean
}

interface ActivePeekHydrationCancel {
  readonly scheme: string
  readonly cancel: () => void
}

interface WrappedModelWordLookupState {
  refCount: number
  readonly restore: () => void
}

const MAX_PEEK_MODELS = 16
const SUPPORTED_LANGUAGES = '*'
const MODULE_OR_ASSET_CONTEXT_RE =
  /(?:\bfrom\s*|^\s*import\s+(?:type\s+)?|\b(?:import|require)\s*\(\s*|\b(?:templateUrl|styleUrl)\s*:\s*|\bstyleUrls\s*:\s*\[[^\]]*|^\s*#\s*include\s*)$/u
const activeBindingsByModelUri = new Map<string, ActiveCodeIntelligenceBinding>()
const activeBindingsByAuthority = new Map<string, ActiveCodeIntelligenceBinding>()
const activePeekHydrationsByAuthority = new Map<string, Set<ActivePeekHydrationCancel>>()
const sameFileJumpCandidatesByModelUri = new Map<string, SameFileJumpCandidate>()
const wrappedWordLookupByModel = new WeakMap<
  monaco.editor.ITextModel,
  WrappedModelWordLookupState
>()

function stripTrailingLineComment(line: string): string {
  for (let i = 0; i < line.length;) {
    const ch = line[i]
    if (ch === '/' && line[i + 1] === '/') return line.slice(0, i)
    if (ch === '/' && line[i + 1] === '*') {
      const close = line.indexOf('*/', i + 2)
      if (close < 0) return line
      i = close + 2
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch
      i += 1
      while (i < line.length) {
        if (line[i] === '\\') {
          i += 2
          continue
        }
        if (line[i] === quote) {
          i += 1
          break
        }
        i += 1
      }
      continue
    }
    i += 1
  }
  return line
}

export function findModulePathLiteralRange(
  model: Pick<monaco.editor.ITextModel, 'getLineContent'> &
    Partial<Pick<monaco.editor.ITextModel, 'getLineCount'>>,
  position: monaco.IPosition,
): monaco.editor.IWordAtPosition | null {
  if (typeof model.getLineContent !== 'function') return null
  const lineCount = typeof model.getLineCount === 'function' ? model.getLineCount() : Infinity
  if (position.lineNumber < 1 || position.lineNumber > lineCount) return null
  const lineText = model.getLineContent(position.lineNumber)
  if (!lineText || lineText.length > 4096) return null

  for (let i = 0; i < lineText.length;) {
    const ch = lineText[i]
    if (ch === '/' && lineText[i + 1] === '/') break
    if (ch === '/' && lineText[i + 1] === '*') {
      const closeComment = lineText.indexOf('*/', i + 2)
      if (closeComment < 0) break
      i = closeComment + 2
      continue
    }
    if (ch === "'" || ch === '"') {
      const quote = ch
      const quoteStart = i
      let j = i + 1
      while (j < lineText.length) {
        if (lineText[j] === '\\') {
          j += 2
          continue
        }
        if (lineText[j] === quote) break
        j += 1
      }
      if (j >= lineText.length) break
      const quoteEnd = j
      const startColumn = quoteStart + 2
      const endColumn = quoteEnd + 1
      if (position.column >= startColumn && position.column <= endColumn) {
        if (endColumn <= startColumn) return null
        const inner = lineText.slice(quoteStart + 1, quoteEnd)
        if (!inner.trim() || inner.length > 512 || /[\r\n\0]/u.test(inner)) return null
        const sameLinePrefix = lineText.slice(0, quoteStart)
        let contextPrefix = sameLinePrefix
        if (/^\s*$/u.test(sameLinePrefix) && position.lineNumber > 1) {
          const startLine = Math.max(1, position.lineNumber - 4)
          const chunks: string[] = []
          for (let ln = startLine; ln < position.lineNumber; ln += 1) {
            chunks.push(stripTrailingLineComment(model.getLineContent(ln)))
          }
          chunks.push(sameLinePrefix)
          contextPrefix = chunks.join(' ').slice(-512)
        }
        const cleanedPrefix = contextPrefix.replace(/\/\*[\s\S]*?\*\//gu, '')
        if (!MODULE_OR_ASSET_CONTEXT_RE.test(cleanedPrefix)) return null
        return { word: inner, startColumn, endColumn }
      }
      i = quoteEnd + 1
      continue
    }
    i += 1
  }
  return null
}
const peekModelPool = new Map<string, PeekPoolEntry>()
const retiredPeekModels = new Set<PeekPoolEntry>()
const peekModelInFlight = new Map<string, Promise<PeekPoolEntry>>()
const hookedTextModelServices = new WeakSet<object>()
let globalProvidersInstalled = false
let opSeq = 0

function nextOperationId(prefix: string): string {
  opSeq += 1
  return `ci-${prefix}-${Date.now().toString(36)}-${opSeq.toString(36)}`
}

function toLspPosition(position: monaco.Position): { line: number; character: number } {
  return {
    line: Math.max(0, position.lineNumber - 1),
    character: Math.max(0, position.column - 1),
  }
}

function toMonacoRange(range: CodeRange): monaco.IRange {
  return {
    startLineNumber: range.start.line + 1,
    startColumn: range.start.character + 1,
    endLineNumber: range.end.line + 1,
    endColumn: range.end.character + 1,
  }
}

function parseDependencyUri(uri: monaco.Uri): {
  readonly targetId: string
  readonly displayName: string
  readonly packageLabel?: string | undefined
  readonly languageId?: string | undefined
} {
  const params = new URLSearchParams(uri.query)
  const segments = uri.path.replace(/^\/+/u, '').split('/').filter(Boolean)
  const queryId = params.get('id')
  if (queryId) {
    return {
      targetId: queryId,
      displayName: segments.at(-1) || 'declaration.d.ts',
      packageLabel: params.get('pkg') ?? undefined,
      languageId: params.get('lang') ?? undefined,
    }
  }
  return {
    targetId: decodeURIComponent(segments[0] ?? ''),
    displayName: segments.slice(1).join('/') || segments[0] || 'declaration.d.ts',
    packageLabel: params.get('pkg') ?? undefined,
    languageId: params.get('lang') ?? undefined,
  }
}

function targetToUri(
  binding: ActiveCodeIntelligenceBinding,
  sourceModelUri: monaco.Uri,
  target: CodeTarget,
): monaco.Uri {
  if (target.kind === 'workspace') {
    if (target.relativePath === binding.relativePath) {
      return sourceModelUri
    }
    return monaco.Uri.from({
      scheme: 'pact-code',
      authority: binding.authority,
      path: `/${target.relativePath.replace(/^\/+/u, '')}`,
    })
  }
  const params = new URLSearchParams()
  params.set('id', target.targetId)
  if (target.packageLabel) params.set('pkg', target.packageLabel)
  if (target.languageId) params.set('lang', target.languageId)
  const cleanPkg = target.packageLabel?.replace(/^\/+|\/+$/gu, '')
  const cleanName = target.displayName.replace(/^\/+/u, '') || 'declaration.d.ts'
  return monaco.Uri.from({
    scheme: 'pact-dep',
    authority: binding.authority,
    path: cleanPkg ? `/${cleanPkg}/${cleanName}` : `/${cleanName}`,
    query: params.toString(),
  })
}

function toLocationLinks(
  binding: ActiveCodeIntelligenceBinding,
  sourceModel: monaco.editor.ITextModel,
  originPosition: monaco.Position,
  targets: readonly CodeTarget[],
): monaco.languages.LocationLink[] {
  const pathMatch = findModulePathLiteralRange(sourceModel, originPosition)
  const originSelectionRange: monaco.IRange | undefined = pathMatch
    ? {
        startLineNumber: originPosition.lineNumber,
        startColumn: pathMatch.startColumn,
        endLineNumber: originPosition.lineNumber,
        endColumn: pathMatch.endColumn,
      }
    : undefined
  return targets.map((target) => ({
    ...(originSelectionRange ? { originSelectionRange } : {}),
    uri: targetToUri(binding, sourceModel.uri, target),
    range: toMonacoRange(target.range),
    targetSelectionRange: toMonacoRange(target.selectionRange),
  }))
}

function toLocations(
  binding: ActiveCodeIntelligenceBinding,
  sourceModelUri: monaco.Uri,
  targets: readonly CodeTarget[],
): monaco.languages.Location[] {
  return targets.map((target) => ({
    uri: targetToUri(binding, sourceModelUri, target),
    range: toMonacoRange(target.selectionRange),
  }))
}

function totalOccupiedPeekSlots(): number {
  return peekModelPool.size + retiredPeekModels.size + peekModelInFlight.size
}

function findRetiredPeekEntry(uriString: string): PeekPoolEntry | undefined {
  for (const entry of retiredPeekModels) {
    if (entry.uriString === uriString && !entry.model.isDisposed()) return entry
  }
  return undefined
}

function disposePeekEntry(entry: PeekPoolEntry): void {
  if (peekModelPool.get(entry.uriString) === entry) {
    peekModelPool.delete(entry.uriString)
  }
  retiredPeekModels.delete(entry)
  entry.languageSupport?.release()
  if (!entry.model.isDisposed()) {
    entry.model.dispose()
  }
}

function evictPeekPoolIfNeeded(targetSize = MAX_PEEK_MODELS, excludeUri?: string): void {
  if (totalOccupiedPeekSlots() <= targetSize) return
  for (const [key, entry] of peekModelPool.entries()) {
    if (totalOccupiedPeekSlots() <= targetSize) break
    if (key === excludeUri || entry.refCount > 0) continue
    disposePeekEntry(entry)
  }
}

export function disposePeekModelsForAuthority(
  authority: string,
  scheme?: 'pact-code' | 'pact-dep',
): void {
  const pendingHydrations = activePeekHydrationsByAuthority.get(authority)
  if (pendingHydrations) {
    const toCancel: ActivePeekHydrationCancel[] = []
    for (const item of pendingHydrations) {
      if (!scheme || item.scheme === scheme) {
        pendingHydrations.delete(item)
        toCancel.push(item)
      }
    }
    if (
      pendingHydrations.size === 0 &&
      activePeekHydrationsByAuthority.get(authority) === pendingHydrations
    ) {
      activePeekHydrationsByAuthority.delete(authority)
    }
    for (const item of toCancel) item.cancel()
  }
  const prefixes =
    scheme === 'pact-code'
      ? [`pact-code://${authority}/`]
      : scheme === 'pact-dep'
        ? [`pact-dep://${authority}/`]
        : [`pact-code://${authority}/`, `pact-dep://${authority}/`]
  for (const key of peekModelInFlight.keys()) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      peekModelInFlight.delete(key)
    }
  }
  for (const [key, entry] of peekModelPool.entries()) {
    if (prefixes.some((prefix) => key.startsWith(prefix))) {
      peekModelPool.delete(key)
      entry.invalidated = true
      if (entry.refCount === 0) {
        disposePeekEntry(entry)
      } else {
        retiredPeekModels.add(entry)
      }
    }
  }
}

async function hydratePeekModel(uri: monaco.Uri): Promise<PeekPoolEntry> {
  const uriString = uri.toString()
  const cached = peekModelPool.get(uriString)
  if (cached && !cached.invalidated && !cached.model.isDisposed()) {
    peekModelPool.delete(uriString)
    peekModelPool.set(uriString, cached)
    return cached
  }
  const inFlight = peekModelInFlight.get(uriString)
  if (inFlight) {
    return inFlight
  }

  const binding = activeBindingsByAuthority.get(uri.authority)
  if (!binding) {
    throw new Error('Code intelligence session unavailable')
  }

  // Reserve capacity before hydrating a new Peek model so active + retired + in-flight never exceeds MAX_PEEK_MODELS.
  evictPeekPoolIfNeeded(MAX_PEEK_MODELS - 1)
  if (totalOccupiedPeekSlots() >= MAX_PEEK_MODELS) {
    throw new Error('Peek model capacity reached')
  }

  let cancelled = false
  let currentRelease: (() => void) | undefined
  const isAborted = (): boolean =>
    cancelled || activeBindingsByAuthority.get(uri.authority) !== binding
  const cancelItem: ActivePeekHydrationCancel = {
    scheme: uri.scheme,
    cancel: () => {
      cancelled = true
      currentRelease?.()
    },
  }
  let authorityHydrations = activePeekHydrationsByAuthority.get(uri.authority)
  if (!authorityHydrations) {
    authorityHydrations = new Set()
    activePeekHydrationsByAuthority.set(uri.authority, authorityHydrations)
  }
  const trackedHydrations = authorityHydrations
  trackedHydrations.add(cancelItem)

  const promise = (async (): Promise<PeekPoolEntry> => {
    let content = ''
    let language = 'plaintext'
    if (uri.scheme === 'pact-code') {
      // Yield behind any microtask-scheduled `cancelFlight` from `disposePeekModelsForAuthority`
      // so a same-tick post-refresh Peek request never piggybacks on an invalidated read flight.
      await Promise.resolve()
      if (isAborted()) {
        throw new Error('Code intelligence session closed')
      }
      const relativePath = uri.path.replace(/^\/+/u, '')
      const res = await readProjectFileShared({
        hostKey: binding.hostKey ?? 'local',
        sessionId: binding.sessionId,
        path: relativePath,
        priority: 'background',
        isCancelled: isAborted,
        onRegisterRelease: (release) => {
          currentRelease = release
          if (isAborted()) {
            release()
          }
        },
      })
      if (isAborted()) {
        throw new Error('Code intelligence session closed')
      }
      if (!res?.ok || res.value.binaryFallback) {
        throw new Error('Could not load referenced workspace file')
      }
      content = res.value.content
      language = projectFileLanguage(relativePath) ?? 'plaintext'
    } else if (uri.scheme === 'pact-dep') {
      const { targetId, displayName } = parseDependencyUri(uri)
      const res = await window.pact.readCodeTarget?.({
        sessionId: binding.sessionId,
        leaseId: binding.leaseId,
        targetId,
      })
      if (isAborted()) {
        throw new Error('Code intelligence session closed')
      }
      if (!res?.ok) throw new Error('Could not load referenced dependency declaration')
      content = res.value.content
      language = res.value.languageId || (projectFileLanguage(displayName) ?? 'plaintext')
    } else {
      throw new Error('Unsupported peek URI scheme')
    }

    // Ensure syntax grammar / JSON support lease is acquired and owned by the PeekPoolEntry.
    let acquiredSupport: ProjectFileLanguageSupport | undefined
    try {
      acquiredSupport = await loadProjectFileLanguage(language).catch(() => undefined)
      if (isAborted()) {
        throw new Error('Code intelligence session closed')
      }

      const alreadyPooled = peekModelPool.get(uriString)
      if (alreadyPooled && !alreadyPooled.invalidated && !alreadyPooled.model.isDisposed()) {
        peekModelPool.delete(uriString)
        peekModelPool.set(uriString, alreadyPooled)
        return alreadyPooled
      }

      evictPeekPoolIfNeeded(MAX_PEEK_MODELS, uriString)
      if (peekModelPool.size + retiredPeekModels.size >= MAX_PEEK_MODELS) {
        throw new Error('Peek model capacity reached')
      }

      const existing = monaco.editor.getModel(uri)
      const model = existing ?? monaco.editor.createModel(content, language, uri)
      const entry: PeekPoolEntry = {
        uriString,
        model,
        languageSupport: acquiredSupport,
        refCount: 0,
        invalidated: false,
      }
      acquiredSupport = undefined
      let supportReleased = false
      const releaseSupportOnce = (): void => {
        if (supportReleased) return
        supportReleased = true
        entry.languageSupport?.release()
      }
      model.onWillDispose(() => {
        if (peekModelPool.get(uriString) === entry) {
          peekModelPool.delete(uriString)
        }
        retiredPeekModels.delete(entry)
        releaseSupportOnce()
      })
      peekModelPool.set(uriString, entry)
      return entry
    } finally {
      acquiredSupport?.release()
    }
  })()

  peekModelInFlight.set(uriString, promise)
  try {
    return await promise
  } finally {
    trackedHydrations.delete(cancelItem)
    if (
      trackedHydrations.size === 0 &&
      activePeekHydrationsByAuthority.get(uri.authority) === trackedHydrations
    ) {
      activePeekHydrationsByAuthority.delete(uri.authority)
    }
    if (peekModelInFlight.get(uriString) === promise) {
      peekModelInFlight.delete(uriString)
    }
  }
}

export function installTextModelServiceHook(): void {
  try {
    const service = StandaloneServices.get(ITextModelService)
    if (!service || typeof service.createModelReference !== 'function') return
    if (hookedTextModelServices.has(service)) return
    hookedTextModelServices.add(service)
    const original = service.createModelReference.bind(service)
    service.createModelReference = async (
      resource: monaco.Uri,
    ): Promise<MonacoTextModelReference> => {
      if (resource.scheme !== 'pact-code' && resource.scheme !== 'pact-dep') {
        return original(resource)
      }
      const uriString = resource.toString()
      // Never hand a retired Peek model to Monaco's native immortal reference bypass;
      // bind a counted reference to the retired entry until its last Peek consumer closes.
      const retiredEntry = findRetiredPeekEntry(uriString)
      if (retiredEntry) {
        retiredEntry.refCount += 1
        let disposed = false
        return {
          object: {
            textEditorModel: retiredEntry.model,
            dispose() {
              // Managed by reference dispose below.
            },
          },
          dispose() {
            if (disposed) return
            disposed = true
            retiredEntry.refCount = Math.max(0, retiredEntry.refCount - 1)
            if (retiredEntry.refCount === 0) {
              disposePeekEntry(retiredEntry)
            }
          },
        }
      }
      // If a live model exists outside the peek pool (i.e. the active editor's own model),
      // delegate to Monaco's native immortal reference so eviction never disposes the live editor.
      if (
        !peekModelPool.has(uriString) &&
        !peekModelInFlight.has(uriString) &&
        monaco.editor.getModel(resource)
      ) {
        return original(resource)
      }
      const entry = await hydratePeekModel(resource)
      entry.refCount += 1
      let disposed = false
      return {
        object: {
          textEditorModel: entry.model,
          dispose() {
            // Managed by reference dispose below.
          },
        },
        dispose() {
          if (disposed) return
          disposed = true
          entry.refCount = Math.max(0, entry.refCount - 1)
          if (entry.invalidated && entry.refCount === 0) {
            disposePeekEntry(entry)
          } else {
            evictPeekPoolIfNeeded()
          }
        },
      }
    }
  } catch {
    // Non-browser test mocks without StandaloneServices skip cleanly.
  }
}

function installGlobalCodeIntelligenceProviders(): void {
  if (globalProvidersInstalled) return
  globalProvidersInstalled = true
  installTextModelServiceHook()

  // Intercept cross-file Go to Definition / TypeDefinition / Implementation / Peek double-click
  monaco.editor.registerEditorOpener({
    openCodeEditor(_source, resource, selectionOrPosition) {
      if (resource.scheme !== 'pact-code' && resource.scheme !== 'pact-dep') {
        return false
      }
      const binding = activeBindingsByAuthority.get(resource.authority)
      if (!binding) return false
      const line =
        selectionOrPosition && 'startLineNumber' in selectionOrPosition
          ? selectionOrPosition.startLineNumber
          : selectionOrPosition?.lineNumber
      const column =
        selectionOrPosition && 'startColumn' in selectionOrPosition
          ? selectionOrPosition.startColumn
          : selectionOrPosition?.column
      if (resource.scheme === 'pact-code') {
        const relativePath = resource.path.replace(/^\/+/u, '')
        binding.onOpenWorkspaceFile(relativePath, { line, column })
        return true
      }
      const depTarget = parseDependencyUri(resource)
      binding.onOpenDependencyTarget({
        targetId: depTarget.targetId,
        displayName: depTarget.displayName,
        packageLabel: depTarget.packageLabel,
        languageId: depTarget.languageId,
        line,
        column,
      })
      return true
    },
  })

  async function withCurrentBinding<T>(
    prefix: string,
    model: monaco.editor.ITextModel,
    token: monaco.CancellationToken,
    run: (binding: ActiveCodeIntelligenceBinding, operationId: string) => Promise<T | null>,
  ): Promise<T | null> {
    const uriString = model.uri.toString()
    const binding = activeBindingsByModelUri.get(uriString)
    if (!binding || token.isCancellationRequested) return null
    const startVersionId =
      typeof model.getVersionId === 'function' ? model.getVersionId() : undefined
    const operationId = nextOperationId(prefix)
    const cancelSub = token.onCancellationRequested(() => {
      void window.pact
        .cancelCodeIntelligenceRequest?.({
          sessionId: binding.sessionId,
          leaseId: binding.leaseId,
          operationId,
        })
        .catch(() => undefined)
    })
    try {
      const result = await run(binding, operationId)
      if (
        token.isCancellationRequested ||
        model.isDisposed?.() ||
        activeBindingsByModelUri.get(uriString) !== binding ||
        (startVersionId !== undefined &&
          typeof model.getVersionId === 'function' &&
          model.getVersionId() !== startVersionId)
      ) {
        return null
      }
      return result
    } catch {
      return null
    } finally {
      cancelSub.dispose()
    }
  }

  // Pure native VS Code Hover: signature + JSDoc ONLY, strictly isTrusted: false
  monaco.languages.registerHoverProvider(SUPPORTED_LANGUAGES, {
    async provideHover(model, position, token) {
      return withCurrentBinding('hover', model, token, async (binding, operationId) => {
        const res = await window.pact.readCodeHover?.({
          sessionId: binding.sessionId,
          leaseId: binding.leaseId,
          operationId,
          relativePath: binding.relativePath,
          contentHash: binding.contentHash,
          sourceKind: binding.sourceKind,
          position: toLspPosition(position),
        })
        if (!res?.ok || !res.value.hover) return null
        return {
          contents: [{ value: res.value.hover.markdown, isTrusted: false }],
          ...(res.value.hover.range ? { range: toMonacoRange(res.value.hover.range) } : {}),
        }
      })
    },
  })

  async function queryLocations(
    kind: 'definition' | 'typeDefinition' | 'implementation' | 'references',
    model: monaco.editor.ITextModel,
    position: monaco.Position,
    token: monaco.CancellationToken,
    includeDeclaration?: boolean,
  ): Promise<readonly CodeTarget[] | null> {
    return withCurrentBinding(kind, model, token, async (binding, operationId) => {
      const res = await window.pact.queryCodeLocations?.({
        sessionId: binding.sessionId,
        leaseId: binding.leaseId,
        operationId,
        kind,
        relativePath: binding.relativePath,
        contentHash: binding.contentHash,
        sourceKind: binding.sourceKind,
        position: toLspPosition(position),
        ...(includeDeclaration !== undefined ? { includeDeclaration } : {}),
      })
      if (!res?.ok) return null
      return res.value.targets
    })
  }

  function recordSameFileJumpCandidate(
    binding: ActiveCodeIntelligenceBinding,
    modelUri: string,
    position: monaco.Position,
    targets: readonly CodeTarget[],
  ): void {
    const targetLines = new Set<number>()
    for (const target of targets) {
      if (target.kind === 'workspace' && target.relativePath === binding.relativePath) {
        targetLines.add(target.selectionRange.start.line + 1)
        targetLines.add(target.range.start.line + 1)
      }
    }
    if (targetLines.size > 0) {
      sameFileJumpCandidatesByModelUri.set(modelUri, {
        modelUri,
        fromLine: position.lineNumber,
        fromColumn: position.column,
        targetLines,
        at: Date.now(),
      })
    }
  }

  monaco.languages.registerDefinitionProvider(SUPPORTED_LANGUAGES, {
    async provideDefinition(model, position, token) {
      const binding = activeBindingsByModelUri.get(model.uri.toString())
      if (!binding) return null
      const targets = await queryLocations('definition', model, position, token)
      if (!targets?.length) return null
      recordSameFileJumpCandidate(binding, model.uri.toString(), position, targets)
      return toLocationLinks(binding, model, position, targets)
    },
  })

  monaco.languages.registerTypeDefinitionProvider(SUPPORTED_LANGUAGES, {
    async provideTypeDefinition(model, position, token) {
      const binding = activeBindingsByModelUri.get(model.uri.toString())
      if (!binding) return null
      const targets = await queryLocations('typeDefinition', model, position, token)
      if (!targets?.length) return null
      recordSameFileJumpCandidate(binding, model.uri.toString(), position, targets)
      return toLocationLinks(binding, model, position, targets)
    },
  })

  monaco.languages.registerImplementationProvider(SUPPORTED_LANGUAGES, {
    async provideImplementation(model, position, token) {
      const binding = activeBindingsByModelUri.get(model.uri.toString())
      if (!binding) return null
      const targets = await queryLocations('implementation', model, position, token)
      if (!targets?.length) return null
      recordSameFileJumpCandidate(binding, model.uri.toString(), position, targets)
      return toLocationLinks(binding, model, position, targets)
    },
  })

  monaco.languages.registerReferenceProvider(SUPPORTED_LANGUAGES, {
    async provideReferences(model, position, context, token) {
      const binding = activeBindingsByModelUri.get(model.uri.toString())
      if (!binding) return null
      const targets = await queryLocations(
        'references',
        model,
        position,
        token,
        context.includeDeclaration,
      )
      return targets?.length ? toLocations(binding, model.uri, targets) : null
    },
  })
}

/**
 * Binds an active Code Lens Monaco editor model to the live Code Intelligence lease.
 * Returns a cleanup callback that unregisters the model URI immediately on unmount or model swap.
 */
function acquireModelWordLookup(model: monaco.editor.ITextModel): () => void {
  if (typeof model.getLineContent !== 'function' || typeof model.getWordAtPosition !== 'function') {
    return () => undefined
  }
  const existing = wrappedWordLookupByModel.get(model)
  if (existing) {
    existing.refCount += 1
    let released = false
    return () => {
      if (released) return
      released = true
      if (wrappedWordLookupByModel.get(model) !== existing) return
      existing.refCount -= 1
      if (existing.refCount <= 0) {
        existing.restore()
      }
    }
  }

  const ownDescriptor = Object.getOwnPropertyDescriptor(model, 'getWordAtPosition')
  const baseGetWord = model.getWordAtPosition.bind(model)
  const wrappedGetWord = (pos: monaco.IPosition): monaco.editor.IWordAtPosition | null =>
    findModulePathLiteralRange(model, pos) ?? baseGetWord(pos)
  model.getWordAtPosition = wrappedGetWord

  let disposeSub: monaco.IDisposable | undefined
  const state: WrappedModelWordLookupState = {
    refCount: 1,
    restore: () => {
      if (wrappedWordLookupByModel.get(model) !== state) return
      wrappedWordLookupByModel.delete(model)
      disposeSub?.dispose()
      if (Object.getOwnPropertyDescriptor(model, 'getWordAtPosition')?.value !== wrappedGetWord) {
        return
      }
      if (ownDescriptor) {
        Object.defineProperty(model, 'getWordAtPosition', ownDescriptor)
      } else {
        Reflect.deleteProperty(model, 'getWordAtPosition')
      }
    },
  }
  disposeSub = model.onWillDispose?.(() => {
    state.restore()
  })
  wrappedWordLookupByModel.set(model, state)

  let released = false
  return () => {
    if (released) return
    released = true
    if (wrappedWordLookupByModel.get(model) !== state) return
    state.refCount -= 1
    if (state.refCount <= 0) {
      state.restore()
    }
  }
}

export function clearSameFileJumpCandidates(): void {
  sameFileJumpCandidatesByModelUri.clear()
}

export function bindEditorCodeIntelligence(
  editor: monaco.editor.ICodeEditor | undefined,
  binding: Omit<ActiveCodeIntelligenceBinding, 'authority'> | undefined,
): () => void {
  installGlobalCodeIntelligenceProviders()
  if (!editor || !binding || !binding.contentHash) return () => undefined

  let currentUri: string | undefined
  let currentAuthority: string | undefined
  let currentBinding: ActiveCodeIntelligenceBinding | undefined
  let restoreWordAtPosition: (() => void) | undefined

  const unregister = (): void => {
    restoreWordAtPosition?.()
    restoreWordAtPosition = undefined
    if (currentUri && activeBindingsByModelUri.get(currentUri) === currentBinding) {
      activeBindingsByModelUri.delete(currentUri)
      sameFileJumpCandidatesByModelUri.delete(currentUri)
    }
    if (currentAuthority && activeBindingsByAuthority.get(currentAuthority) === currentBinding) {
      activeBindingsByAuthority.delete(currentAuthority)
      const pendingHydrations = activePeekHydrationsByAuthority.get(currentAuthority)
      if (pendingHydrations) {
        activePeekHydrationsByAuthority.delete(currentAuthority)
        for (const item of pendingHydrations) item.cancel()
      }
      for (const key of peekModelInFlight.keys()) {
        if (
          key.startsWith(`pact-code://${currentAuthority}/`) ||
          key.startsWith(`pact-dep://${currentAuthority}/`)
        ) {
          peekModelInFlight.delete(key)
        }
      }
    }
    currentUri = undefined
    currentAuthority = undefined
    currentBinding = undefined
  }

  const modelMatchesBindingPath = (model: monaco.editor.ITextModel): boolean => {
    const modelPath = model.uri.path.replace(/^\/+/u, '')
    const expectedPath = binding.relativePath.replace(/\\/gu, '/').replace(/^\/+/u, '')
    return !modelPath || modelPath === expectedPath
  }

  const registerCurrentModel = (): void => {
    unregister()
    const model = editor.getModel()
    if (!model || model.isDisposed() || !modelMatchesBindingPath(model)) return
    const uriString = model.uri.toString()
    const authority = model.uri.authority || 'codelens'
    const fullBinding: ActiveCodeIntelligenceBinding = { ...binding, authority }
    activeBindingsByModelUri.set(uriString, fullBinding)
    activeBindingsByAuthority.set(authority, fullBinding)
    currentUri = uriString
    currentAuthority = authority
    currentBinding = fullBinding
    restoreWordAtPosition = acquireModelWordLookup(model)
  }

  registerCurrentModel()
  const modelListener = editor.onDidChangeModel(() => {
    registerCurrentModel()
  })
  const cursorListener = editor.onDidChangeCursorPosition?.((event) => {
    if (!currentUri || !currentBinding?.onNavigateSameFile) return
    const candidate = sameFileJumpCandidatesByModelUri.get(currentUri)
    if (!candidate) return
    if (Date.now() - candidate.at > 2500) {
      sameFileJumpCandidatesByModelUri.delete(currentUri)
      return
    }
    if (
      candidate.targetLines.has(event.position.lineNumber) &&
      event.position.lineNumber !== candidate.fromLine &&
      (event.source === 'api' ||
        event.source === 'mouse' ||
        event.reason === monaco.editor.CursorChangeReason.Explicit)
    ) {
      sameFileJumpCandidatesByModelUri.delete(currentUri)
      currentBinding.onNavigateSameFile({
        fromLine: candidate.fromLine,
        fromColumn: candidate.fromColumn,
        toLine: event.position.lineNumber,
        toColumn: event.position.column,
      })
    }
  })

  return () => {
    cursorListener?.dispose()
    modelListener.dispose()
    unregister()
  }
}
