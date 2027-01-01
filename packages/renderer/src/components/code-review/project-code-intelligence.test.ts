// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge } from '@pact/contracts'

interface FakeModel {
  uri: { toString(): string; scheme: string; authority: string; path: string; query: string }
  disposed: boolean
  versionId: number
  willDisposeListeners: Array<() => void>
  isDisposed(): boolean
  getVersionId(): number
  dispose(): void
  onWillDispose(cb: () => void): { dispose(): void }
}

const { modelsMap, createdModels, originalCreateRef, serviceObj, capturedHandlers } = vi.hoisted(
  () => {
    const models = new Map<string, FakeModel>()
    const created: string[] = []
    const origRef = vi.fn<
      (resource: { toString(): string }) => Promise<{
        object: { textEditorModel: FakeModel | undefined; dispose(): void }
        dispose(): void
      }>
    >(async (resource) => ({
      object: { textEditorModel: models.get(resource.toString()), dispose: () => undefined },
      dispose: () => undefined,
    }))
    const svc: {
      createModelReference: (resource: { toString(): string }) => Promise<{
        object: { textEditorModel: FakeModel | undefined; dispose(): void }
        dispose(): void
      }>
    } = {
      createModelReference: (resource) => origRef(resource),
    }
    const handlers: {
      hoverProvider:
        | {
            provideHover: (model: unknown, position: unknown, token: unknown) => Promise<unknown>
          }
        | undefined
      definitionProvider:
        | {
            provideDefinition: (
              model: unknown,
              position: unknown,
              token: unknown,
            ) => Promise<Array<{
              uri: { scheme: string; path: string; query: string; toString(): string }
              originSelectionRange?: {
                startLineNumber: number
                startColumn: number
                endLineNumber: number
                endColumn: number
              }
            }> | null>
          }
        | undefined
      editorOpener:
        | {
            openCodeEditor: (source: unknown, resource: unknown, selection?: unknown) => boolean
          }
        | undefined
    } = {
      hoverProvider: undefined,
      definitionProvider: undefined,
      editorOpener: undefined,
    }
    return {
      modelsMap: models,
      createdModels: created,
      originalCreateRef: origRef,
      serviceObj: svc,
      capturedHandlers: handlers,
    }
  },
)

function makeFakeUri(scheme: string, authority: string, path: string, query = '') {
  return {
    scheme,
    authority,
    path,
    query,
    toString: () => `${scheme}://${authority}${path}${query ? `?${query}` : ''}`,
  }
}

vi.mock('monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js', () => ({}))
vi.mock('monaco-editor/editor/contrib/gotoSymbol/browser/goToCommands.js', () => ({}))
vi.mock(
  'monaco-editor/editor/contrib/gotoSymbol/browser/link/goToDefinitionAtPosition.js',
  () => ({}),
)
vi.mock(
  'monaco-editor/editor/standalone/browser/referenceSearch/standaloneReferenceSearch.js',
  () => ({}),
)
vi.mock('monaco-editor/editor/contrib/hover/browser/hoverContribution.js', () => ({}))
vi.mock('monaco-editor/editor/contrib/stickyScroll/browser/stickyScrollContribution.js', () => ({}))
vi.mock('monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter.js', () => ({}))
vi.mock('../project-file/project-file-language-loader', () => ({
  loadProjectFileLanguage: vi.fn<() => Promise<void>>(async () => undefined),
}))
vi.mock('monaco-editor/editor/common/services/resolverService.js', () => ({
  ITextModelService: Symbol('ITextModelService'),
}))
vi.mock('monaco-editor/editor/standalone/browser/standaloneServices.js', () => ({
  StandaloneServices: {
    get: () => serviceObj,
  },
}))
vi.mock('monaco-editor/editor/editor.api.js', () => ({
  Position: class {
    lineNumber: number
    column: number
    constructor(lineNumber: number, column: number) {
      this.lineNumber = lineNumber
      this.column = column
    }
  },
  Uri: {
    from: ({
      scheme,
      authority,
      path,
      query,
    }: {
      scheme: string
      authority: string
      path: string
      query?: string
    }) => makeFakeUri(scheme, authority, path, query ?? ''),
    parse: (s: string) => {
      const [base = s, query = ''] = s.split('?')
      const m = /^([^:]+):\/\/([^/]+)(\/.*)$/u.exec(base)!
      return makeFakeUri(m[1]!, m[2]!, m[3]!, query)
    },
  },
  editor: {
    getModel: (uri: { toString(): string }) => {
      const m = modelsMap.get(uri.toString())
      return m && !m.disposed ? m : null
    },
    createModel: (
      _content: string,
      _lang: string,
      uri: { toString(): string; scheme: string; authority: string; path: string; query: string },
    ) => {
      const listeners: Array<() => void> = []
      const m: FakeModel = {
        uri,
        disposed: false,
        versionId: 1,
        willDisposeListeners: listeners,
        isDisposed() {
          return m.disposed
        },
        getVersionId() {
          return m.versionId
        },
        dispose() {
          if (m.disposed) return
          for (const fn of listeners.slice()) fn()
          m.disposed = true
          modelsMap.delete(uri.toString())
        },
        onWillDispose(cb: () => void) {
          listeners.push(cb)
          return { dispose: () => undefined }
        },
      }
      modelsMap.set(uri.toString(), m)
      createdModels.push(uri.toString())
      return m
    },
    registerEditorOpener: (opener: typeof capturedHandlers.editorOpener) => {
      capturedHandlers.editorOpener = opener
      return { dispose: () => undefined }
    },
  },
  languages: {
    registerHoverProvider: (
      _selector: unknown,
      provider: typeof capturedHandlers.hoverProvider,
    ) => {
      capturedHandlers.hoverProvider = provider
      return { dispose: () => undefined }
    },
    registerDefinitionProvider: (
      _selector: unknown,
      provider: typeof capturedHandlers.definitionProvider,
    ) => {
      capturedHandlers.definitionProvider = provider
      return { dispose: () => undefined }
    },
    registerTypeDefinitionProvider: () => ({ dispose: () => undefined }),
    registerImplementationProvider: () => ({ dispose: () => undefined }),
    registerReferenceProvider: () => ({ dispose: () => undefined }),
    registerDocumentSymbolProvider: () => ({ dispose: () => undefined }),
  },
}))

import * as monaco from 'monaco-editor/editor/editor.api.js'

import {
  bindEditorCodeIntelligence,
  disposePeekModelsForAuthority,
  findModulePathLiteralRange,
  installTextModelServiceHook,
} from './project-code-intelligence'

describe('project-code-intelligence PeekModelPool (F1)', () => {
  const originalPact = window.pact

  beforeEach(() => {
    modelsMap.clear()
    createdModels.length = 0
    originalCreateRef.mockClear()
  })

  afterEach(() => {
    disposePeekModelsForAuthority('auth-1')
    disposePeekModelsForAuthority('auth-2')
    window.pact = originalPact
  })

  it('tracks refCount across repeated hits, deduplicates concurrent misses via single-flight, and blocks late models after authority teardown', async () => {
    type ReadRes = Awaited<ReturnType<DesktopBridge['readProjectFile']>>
    let resolveSlowFile: ((value: ReadRes) => void) | undefined
    const readProjectFile = vi.fn<DesktopBridge['readProjectFile']>(async ({ sessionId, path }) => {
      if (path === 'src/slow.ts') {
        return new Promise<ReadRes>((resolve) => {
          resolveSlowFile = resolve
        })
      }
      return {
        ok: true,
        value: {
          sessionId,
          relativePath: path,
          content: `// ${path}\n`,
          contentHash: 'a'.repeat(64),
          lineCount: 1,
          updatedAt: '2026-12-30T00:00:00.000Z',
        },
      }
    })
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for DesktopBridge.
    window.pact = {
      readProjectFile,
    } as unknown as DesktopBridge

    const primaryUri = monaco.Uri.parse('pact-code://auth-1/src/main.ts')
    const primaryModel = monaco.editor.createModel(
      'export const main = 1\n',
      'typescript',
      primaryUri,
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for Monaco ICodeEditor.
    const fakeEditor = {
      getModel: () => primaryModel,
      onDidChangeModel: () => ({ dispose: () => undefined }),
    } as unknown as monaco.editor.ICodeEditor

    const unbind = bindEditorCodeIntelligence(fakeEditor, {
      sessionId: '11111111-1111-4111-8111-111111111111',
      leaseId: 'lease-1',
      relativePath: 'src/main.ts',
      contentHash: 'a'.repeat(64),
      sourceKind: 'file',
      onOpenWorkspaceFile: vi.fn<() => void>(),
      onOpenDependencyTarget: vi.fn<() => void>(),
    })
    // Calling hook install again is idempotent (WeakSet guard).
    installTextModelServiceHook()

    // (a) Concurrent misses for the same URI trigger ONLY ONE readProjectFile IPC (single-flight).
    const uriA = monaco.Uri.parse('pact-code://auth-1/src/a.ts')
    const [refA1, refA2] = await Promise.all([
      serviceObj.createModelReference(uriA),
      serviceObj.createModelReference(uriA),
    ])
    expect(readProjectFile).toHaveBeenCalledTimes(1)
    expect(refA1.object.textEditorModel).toBe(refA2.object.textEditorModel)

    // Release one ref -> refCount is still 1; load 18 more models -> uriA must NOT be evicted!
    refA1.dispose()
    for (let i = 0; i < 18; i += 1) {
      const u = monaco.Uri.parse(`pact-code://auth-1/src/file-${i}.ts`)
      // oxlint-disable-next-line no-await-in-loop -- Populate LRU sequentially.
      const ref = await serviceObj.createModelReference(u)
      ref.dispose()
    }
    const modelA = monaco.editor.getModel(uriA)
    expect(modelA).not.toBeNull()
    expect(modelA?.isDisposed()).toBe(false)

    // Now release the second ref -> pool trims cleanly.
    refA2.dispose()

    // (b) Primary live editor model bypasses peek pool and delegates to originalCreateRef.
    await serviceObj.createModelReference(primaryUri)
    expect(originalCreateRef).toHaveBeenCalledWith(primaryUri)

    // (c) Mid-flight readProjectFile aborted when authority unbinds -> throws & creates NO zombie model.
    const slowUri = monaco.Uri.parse('pact-code://auth-1/src/slow.ts')
    const slowPromise = serviceObj.createModelReference(slowUri)
    unbind()
    disposePeekModelsForAuthority('auth-1')
    resolveSlowFile?.({
      ok: true,
      value: {
        sessionId: '11111111-1111-4111-8111-111111111111',
        relativePath: 'src/slow.ts',
        content: 'export const late = 1\n',
        contentHash: 'b'.repeat(64),
        lineCount: 1,
        updatedAt: '2026-12-30T00:00:00.000Z',
      },
    })
    await expect(slowPromise).rejects.toThrow(/closed|unavailable/u)
    expect(monaco.editor.getModel(slowUri)).toBeNull()

    // (d) Invalidating an active Peek model retires it without disposing while refCount > 0,
    // prevents originalCreateRef bypass, and disposes once all refs close.
    const unbind2 = bindEditorCodeIntelligence(fakeEditor, {
      sessionId: '11111111-1111-4111-8111-111111111111',
      leaseId: 'lease-2',
      relativePath: 'src/main.ts',
      contentHash: 'a'.repeat(64),
      sourceKind: 'file',
      onOpenWorkspaceFile: vi.fn<() => void>(),
      onOpenDependencyTarget: vi.fn<() => void>(),
    })
    originalCreateRef.mockClear()
    const retiredUri = monaco.Uri.parse('pact-code://auth-1/src/retired.ts')
    const refRetired1 = await serviceObj.createModelReference(retiredUri)
    disposePeekModelsForAuthority('auth-1', 'pact-code')
    // Model stays alive while refRetired1 is held
    expect(refRetired1.object.textEditorModel?.isDisposed()).toBe(false)
    // Requesting the same retired URI binds a counted ref instead of bypassing to originalCreateRef
    const refRetired2 = await serviceObj.createModelReference(retiredUri)
    expect(originalCreateRef).not.toHaveBeenCalled()
    expect(refRetired2.object.textEditorModel).toBe(refRetired1.object.textEditorModel)
    refRetired1.dispose()
    expect(refRetired2.object.textEditorModel?.isDisposed()).toBe(false)
    refRetired2.dispose()
    expect(monaco.editor.getModel(retiredUri)).toBeNull()
    unbind2()
  })

  it('encodes external pact-dep URIs with clean package paths (no UUID in path) and round-trips targetId via query', async () => {
    const targetId = 'c532e8d0-4fa8-47d5-b1d6-ea8d2f152b35'
    const readCodeTarget = vi.fn<NonNullable<DesktopBridge['readCodeTarget']>>(async () => ({
      ok: true,
      value: {
        targetId,
        displayName: 'lib.webworker.d.ts',
        packageLabel: 'typescript',
        languageId: 'typescript',
        content: 'interface IDBRequest {}\n',
        contentHash: 'c'.repeat(64),
        lineCount: 1,
        byteLength: 24,
      },
    }))
    const queryCodeLocations = vi.fn<NonNullable<DesktopBridge['queryCodeLocations']>>(
      async () => ({
        ok: true,
        value: {
          targets: [
            {
              kind: 'dependency',
              targetId,
              displayName: 'lib.webworker.d.ts',
              packageLabel: 'typescript',
              languageId: 'typescript',
              range: { start: { line: 0, character: 10 }, end: { line: 0, character: 20 } },
              selectionRange: {
                start: { line: 0, character: 10 },
                end: { line: 0, character: 20 },
              },
            },
          ],
          truncated: false,
        },
      }),
    )
    const onOpenDependencyTarget = vi.fn<() => void>()
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for DesktopBridge.
    window.pact = {
      readCodeTarget,
      queryCodeLocations,
      cancelCodeIntelligenceRequest: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
        value: undefined,
      })),
    } as unknown as DesktopBridge

    const sourceUri = monaco.Uri.parse('pact-code://auth-dep/src/app.ts')
    const sourceModel = monaco.editor.createModel('const x = 1\n', 'typescript', sourceUri)
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for Monaco ICodeEditor.
    const fakeEditor = {
      getModel: () => sourceModel,
      onDidChangeModel: () => ({ dispose: () => undefined }),
    } as unknown as monaco.editor.ICodeEditor

    const unbind = bindEditorCodeIntelligence(fakeEditor, {
      sessionId: '11111111-1111-4111-8111-111111111111',
      leaseId: 'lease-dep',
      relativePath: 'src/app.ts',
      contentHash: 'd'.repeat(64),
      sourceKind: 'file',
      onOpenWorkspaceFile: vi.fn<() => void>(),
      onOpenDependencyTarget,
    })

    // Retrieve registered definition provider and verify emitted LocationLink URI has NO UUID in `.path`
    const defProvider = capturedHandlers.definitionProvider
    expect(defProvider).toBeDefined()
    const links = await defProvider!.provideDefinition(sourceModel, new monaco.Position(1, 1), {
      isCancellationRequested: false,
      onCancellationRequested: () => ({ dispose: () => undefined }),
    })
    expect(Array.isArray(links)).toBe(true)
    const linkList = Array.isArray(links) ? links : []
    expect(linkList).toHaveLength(1)
    const depUri = linkList[0]!.uri
    expect(depUri.scheme).toBe('pact-dep')
    expect(depUri.path).toBe('/typescript/lib.webworker.d.ts')
    expect(depUri.path).not.toContain(targetId)
    expect(new URLSearchParams(depUri.query).get('id')).toBe(targetId)

    // Verify Peek model hydration reads targetId from query
    const ref = await serviceObj.createModelReference(depUri)
    expect(readCodeTarget).toHaveBeenCalledWith({
      sessionId: '11111111-1111-4111-8111-111111111111',
      leaseId: 'lease-dep',
      targetId,
    })
    ref.dispose()

    // Verify editor opener extracts targetId & packageLabel cleanly
    const opener = capturedHandlers.editorOpener
    expect(opener?.openCodeEditor(fakeEditor, depUri, { lineNumber: 1, column: 11 })).toBe(true)
    expect(onOpenDependencyTarget).toHaveBeenCalledWith({
      targetId,
      displayName: 'lib.webworker.d.ts',
      packageLabel: 'typescript',
      languageId: 'typescript',
      line: 1,
      column: 11,
    })

    unbind()
    disposePeekModelsForAuthority('auth-dep')
  })

  it('recognizes whole module/template path literals across /, -, ., and @ for getWordAtPosition & originSelectionRange without altering normal code identifiers', async () => {
    const lines = [
      "import { WorkspaceActionDialogService } from 'app/workspace-dialog/workspace-action-dialog.service';",
      '@Component({',
      "  templateUrl: './task-board.component.html',",
      '  styleUrls: [',
      "    './task-board.component.scss',",
      '  ],',
      '})',
      'export class TaskBoardProxyService {',
      '  run() { return this.dialogService.confirm(); }',
      '  note = "plain/string-not-an-import";',
      '}',
    ]
    const spec = 'app/workspace-dialog/workspace-action-dialog.service'
    const specStartCol = lines[0]!.indexOf(spec) + 1
    const specEndCol = specStartCol + spec.length

    const baseGetWord = vi.fn<
      (pos: { lineNumber: number; column: number }) => {
        word: string
        startColumn: number
        endColumn: number
      } | null
    >((pos) => {
      if (pos.lineNumber === 9 && pos.column >= 37 && pos.column <= 44) {
        return { word: 'confirm', startColumn: 37, endColumn: 44 }
      }
      // Simulate Monaco default wordPattern returning null on `/`, `-`, `.`
      const ch = lines[pos.lineNumber - 1]?.[pos.column - 1] ?? ''
      if (/[/\-@.]/u.test(ch)) return null
      return { word: 'token', startColumn: pos.column, endColumn: pos.column + 1 }
    })

    const sourceUri = monaco.Uri.parse('pact-code://auth-path/src/task-board.ts')
    const baseModel = monaco.editor.createModel(lines.join('\n'), 'typescript', sourceUri)
    const richModel = Object.assign(baseModel, {
      getLineContent: (ln: number) => lines[ln - 1] ?? '',
      getLineCount: () => lines.length,
      getWordAtPosition: baseGetWord,
    })

    const queryCodeLocations = vi.fn<NonNullable<DesktopBridge['queryCodeLocations']>>(
      async () => ({
        ok: true,
        value: {
          targets: [
            {
              kind: 'workspace',
              relativePath: 'src/app/workspace-dialog/workspace-action-dialog.service.ts',
              range: { start: { line: 2, character: 0 }, end: { line: 6, character: 1 } },
              selectionRange: {
                start: { line: 2, character: 13 },
                end: { line: 2, character: 41 },
              },
            },
          ],
          truncated: false,
        },
      }),
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for DesktopBridge.
    window.pact = {
      queryCodeLocations,
      cancelCodeIntelligenceRequest: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
        value: undefined,
      })),
    } as unknown as DesktopBridge

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for Monaco ICodeEditor.
    const fakeEditor = {
      getModel: () => richModel,
      onDidChangeModel: () => ({ dispose: () => undefined }),
    } as unknown as monaco.editor.ICodeEditor

    const unbind = bindEditorCodeIntelligence(fakeEditor, {
      hostKey: 'remote:host-1',
      sessionId: '11111111-1111-4111-8111-111111111111',
      leaseId: 'lease-path',
      relativePath: 'src/task-board.ts',
      contentHash: 'e'.repeat(64),
      sourceKind: 'file',
      onOpenWorkspaceFile: vi.fn<() => void>(),
      onOpenDependencyTarget: vi.fn<() => void>(),
    })

    // Every character inside the import specifier (including `/`, `-`, `.`, first & last char) returns the FULL path!
    const slashCol = lines[0]!.indexOf('/') + 1
    const dashCol = lines[0]!.indexOf('-') + 1
    const dotCol = lines[0]!.lastIndexOf('.') + 1
    for (const col of [specStartCol, slashCol, dashCol, dotCol, specEndCol]) {
      expect(richModel.getWordAtPosition({ lineNumber: 1, column: col })).toEqual({
        word: spec,
        startColumn: specStartCol,
        endColumn: specEndCol,
      })
    }

    // Multi-line Angular styleUrls & single-line templateUrl also resolve full literal ranges
    const tplCol = lines[2]!.indexOf('task-board.component.html') + 3
    expect(findModulePathLiteralRange(richModel, { lineNumber: 3, column: tplCol })?.word).toBe(
      './task-board.component.html',
    )
    const scssCol = lines[4]!.indexOf('task-board.component.scss') + 3
    expect(findModulePathLiteralRange(richModel, { lineNumber: 5, column: scssCol })?.word).toBe(
      './task-board.component.scss',
    )

    // Plain non-import string literal & normal member call `this.dialogService.confirm` delegate untouched!
    const plainSlashCol = lines[9]!.indexOf('/') + 1
    expect(richModel.getWordAtPosition({ lineNumber: 10, column: plainSlashCol })).toBeNull()
    expect(richModel.getWordAtPosition({ lineNumber: 9, column: 38 })).toEqual({
      word: 'confirm',
      startColumn: 37,
      endColumn: 44,
    })

    // Definition links queried at the `/` separator populate `originSelectionRange` spanning the ENTIRE import path!
    const links = await capturedHandlers.definitionProvider!.provideDefinition(
      richModel,
      new monaco.Position(1, slashCol),
      {
        isCancellationRequested: false,
        onCancellationRequested: () => ({ dispose: () => undefined }),
      },
    )
    expect(links?.[0]?.originSelectionRange).toEqual({
      startLineNumber: 1,
      startColumn: specStartCol,
      endLineNumber: 1,
      endColumn: specEndCol,
    })

    // Unbinding restores original getWordAtPosition cleanly
    unbind()
    expect(richModel.getWordAtPosition({ lineNumber: 1, column: slashCol })).toBeNull()
    disposePeekModelsForAuthority('auth-path')
  })

  it('handles overlapping bind/unbind on a shared model without leaking getWordAtPosition, ignores // comments in multiline lookback, and aborts in-flight pact-code Peek reads on refresh', async () => {
    const lines = [
      "import { WorkspaceActionDialogService } from 'app/workspace-dialog/workspace-action-dialog.service';",
      'const items = [',
      '  // copied from',
      "  'plain/not-an-import-after-comment',",
      '];',
    ]
    const slashCol = lines[0]!.indexOf('/') + 1
    const commentArraySlashCol = lines[3]!.indexOf('/') + 1
    const originalGetWord = vi.fn<() => null>(() => null)

    const sourceUri = monaco.Uri.parse('pact-code://auth-overlap/src/shared.ts')
    const baseModel = monaco.editor.createModel(lines.join('\n'), 'typescript', sourceUri)
    const sharedModel = Object.assign(baseModel, {
      getLineContent: (ln: number) => lines[ln - 1] ?? '',
      getLineCount: () => lines.length,
      getWordAtPosition: originalGetWord,
    })

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for Monaco ICodeEditor.
    const editor1 = {
      getModel: () => sharedModel,
      onDidChangeModel: () => ({ dispose: () => undefined }),
    } as unknown as monaco.editor.ICodeEditor
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for Monaco ICodeEditor.
    const editor2 = {
      getModel: () => sharedModel,
      onDidChangeModel: () => ({ dispose: () => undefined }),
    } as unknown as monaco.editor.ICodeEditor

    type ReadRes = Awaited<ReturnType<DesktopBridge['readProjectFile']>>
    const resolvers = new Map<string, Array<(value: ReadRes) => void>>()
    const readProjectFile = vi.fn<DesktopBridge['readProjectFile']>(
      ({ path }) =>
        new Promise<ReadRes>((resolve) => {
          const list = resolvers.get(path) ?? []
          list.push(resolve)
          resolvers.set(path, list)
        }),
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for DesktopBridge.
    window.pact = {
      readProjectFile,
    } as unknown as DesktopBridge

    const unbind1 = bindEditorCodeIntelligence(editor1, {
      hostKey: 'local',
      sessionId: '11111111-1111-4111-8111-111111111111',
      leaseId: 'lease-overlap-1',
      relativePath: 'src/shared.ts',
      contentHash: 'f'.repeat(64),
      sourceKind: 'file',
      onOpenWorkspaceFile: vi.fn<() => void>(),
      onOpenDependencyTarget: vi.fn<() => void>(),
    })
    const unbind2 = bindEditorCodeIntelligence(editor2, {
      hostKey: 'local',
      sessionId: '11111111-1111-4111-8111-111111111111',
      leaseId: 'lease-overlap-2',
      relativePath: 'src/shared.ts',
      contentHash: 'f'.repeat(64),
      sourceKind: 'file',
      onOpenWorkspaceFile: vi.fn<() => void>(),
      onOpenDependencyTarget: vi.fn<() => void>(),
    })

    // 1. Advisory 2: `// copied from` on preceding line must NOT turn a plain array element into a module path
    expect(
      sharedModel.getWordAtPosition({ lineNumber: 4, column: commentArraySlashCol }),
    ).toBeNull()

    // 2. Finding 3: Unbinding editor1 first keeps wrapper active for editor2; unbinding editor2 restores exact original function!
    expect(sharedModel.getWordAtPosition({ lineNumber: 1, column: slashCol })?.word).toBe(
      'app/workspace-dialog/workspace-action-dialog.service',
    )
    unbind1()
    expect(sharedModel.getWordAtPosition({ lineNumber: 1, column: slashCol })?.word).toBe(
      'app/workspace-dialog/workspace-action-dialog.service',
    )
    unbind2()
    expect(sharedModel.getWordAtPosition).toBe(originalGetWord)
    expect(sharedModel.getWordAtPosition({ lineNumber: 1, column: slashCol })).toBeNull()

    // 3. Finding 2: Queued + refreshed pact-code Peek reads cancel cleanly without leaking or caching stale models
    const unbind3 = bindEditorCodeIntelligence(editor1, {
      hostKey: 'local',
      sessionId: '11111111-1111-4111-8111-111111111111',
      leaseId: 'lease-overlap-3',
      relativePath: 'src/shared.ts',
      contentHash: 'f'.repeat(64),
      sourceKind: 'file',
      onOpenWorkspaceFile: vi.fn<() => void>(),
      onOpenDependencyTarget: vi.fn<() => void>(),
    })

    // Start flight #1 (`src/first.ts`), then queue flight #2 (`src/second.ts`) behind it in background single-flight scheduler
    const firstUri = monaco.Uri.parse('pact-code://auth-overlap/src/first.ts')
    const secondUri = monaco.Uri.parse('pact-code://auth-overlap/src/second.ts')
    const firstPromise = serviceObj.createModelReference(firstUri)
    const secondPromise = serviceObj.createModelReference(secondUri)
    await vi.waitFor(() => {
      expect(readProjectFile).toHaveBeenCalledTimes(1)
    })

    // Complete flight #1 -> flight #2 transitions from `wakeCancel` to `flightRelease`
    resolvers.get('src/first.ts')?.[0]?.({
      ok: true,
      value: {
        sessionId: '11111111-1111-4111-8111-111111111111',
        relativePath: 'src/first.ts',
        content: 'export const first = 1\n',
        contentHash: '1'.repeat(64),
        lineCount: 1,
        updatedAt: '2026-12-30T00:00:00.000Z',
      },
    })
    const firstRef = await firstPromise
    firstRef.dispose()
    await vi.waitFor(() => {
      expect(readProjectFile).toHaveBeenCalledTimes(2)
    })

    // Trigger refresh (`disposePeekModelsForAuthority(auth, 'pact-code')` WITHOUT unbinding editor1!) while `src/second.ts` is in flight
    disposePeekModelsForAuthority('auth-overlap', 'pact-code')

    // Immediately request `src/second.ts` again -> must start a NEW read (#3), NOT reuse the cancelled stale flight!
    const freshSecondPromise = serviceObj.createModelReference(secondUri)

    // Resolve stale read #2 -> `secondPromise` must reject and NOT write stale content to the pool
    resolvers.get('src/second.ts')?.[0]?.({
      ok: true,
      value: {
        sessionId: '11111111-1111-4111-8111-111111111111',
        relativePath: 'src/second.ts',
        content: 'export const staleSecond = 0\n',
        contentHash: '2'.repeat(64),
        lineCount: 1,
        updatedAt: '2026-12-30T00:00:00.000Z',
      },
    })
    await expect(secondPromise).rejects.toThrow(/closed/u)

    await vi.waitFor(() => {
      expect(readProjectFile).toHaveBeenCalledTimes(3)
    })
    resolvers.get('src/second.ts')?.[1]?.({
      ok: true,
      value: {
        sessionId: '11111111-1111-4111-8111-111111111111',
        relativePath: 'src/second.ts',
        content: 'export const freshSecond = 1\n',
        contentHash: '3'.repeat(64),
        lineCount: 1,
        updatedAt: '2026-12-30T00:00:01.000Z',
      },
    })
    const freshSecondRef = await freshSecondPromise
    expect(freshSecondRef.object.textEditorModel?.isDisposed()).toBe(false)
    freshSecondRef.dispose()

    unbind3()
    disposePeekModelsForAuthority('auth-overlap')
  })

  it('discards stale in-flight hover responses after model swap and never binds mismatched model path on onDidChangeModel', async () => {
    let resolveHover!: (value: unknown) => void
    const readCodeHover = vi.fn<() => Promise<unknown>>(
      () =>
        new Promise((resolve) => {
          resolveHover = resolve
        }),
    )
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for DesktopBridge.
    window.pact = {
      readCodeHover,
      cancelCodeIntelligenceRequest: vi.fn<() => Promise<unknown>>(async () => ({
        ok: true,
        value: { cancelled: true },
      })),
    } as unknown as DesktopBridge

    const modelA = monaco.editor.createModel(
      'const alpha = 1\n',
      'typescript',
      monaco.Uri.parse('pact-code://auth-stale/src/a.ts'),
    )
    const modelB = monaco.editor.createModel(
      'const beta = 2\n',
      'typescript',
      monaco.Uri.parse('pact-code://auth-stale/src/b.ts'),
    )
    let activeModel: monaco.editor.ITextModel = modelA
    let modelChangedListener: (() => void) | undefined
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for Monaco ICodeEditor.
    const editor = {
      getModel: () => activeModel,
      onDidChangeModel: (cb: () => void) => {
        modelChangedListener = cb
        return { dispose: () => undefined }
      },
    } as unknown as monaco.editor.ICodeEditor

    const unbind = bindEditorCodeIntelligence(editor, {
      hostKey: 'local',
      sessionId: '11111111-1111-4111-8111-111111111111',
      leaseId: 'lease-stale',
      relativePath: 'src/a.ts',
      contentHash: 'a'.repeat(64),
      sourceKind: 'file',
      onOpenWorkspaceFile: vi.fn<() => void>(),
      onOpenDependencyTarget: vi.fn<() => void>(),
    })

    const hoverProvider = capturedHandlers.hoverProvider
    expect(hoverProvider).toBeDefined()
    const token: monaco.CancellationToken = {
      isCancellationRequested: false,
      onCancellationRequested: () => ({ dispose: () => undefined }),
    }

    // Start hover on modelA, then swap editor model to modelB BEFORE hover resolves
    const pendingHover = hoverProvider!.provideHover(modelA, new monaco.Position(1, 7), token)
    activeModel = modelB
    modelChangedListener?.()

    // Mismatched modelB must NOT be bound to src/a.ts binding!
    const hoverOnB = await hoverProvider!.provideHover(modelB, new monaco.Position(1, 7), token)
    expect(hoverOnB).toBeNull()

    // Resolve stale hover from modelA -> discarded because binding was unregistered!
    resolveHover({
      ok: true,
      value: { hover: { markdown: 'stale-alpha' } },
    })
    expect(await pendingHover).toBeNull()

    unbind()
    modelA.dispose()
    modelB.dispose()
  })
})
