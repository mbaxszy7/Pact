// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DesktopBridge } from '@pact/contracts'

interface FakeModel {
  uri: { toString(): string; scheme: string; authority: string; path: string; query: string }
  disposed: boolean
  willDisposeListeners: Array<() => void>
  isDisposed(): boolean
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
      definitionProvider:
        | {
            provideDefinition: (
              model: unknown,
              position: unknown,
              token: unknown,
            ) => Promise<Array<{
              uri: { scheme: string; path: string; query: string; toString(): string }
            }> | null>
          }
        | undefined
      editorOpener:
        | {
            openCodeEditor: (source: unknown, resource: unknown, selection?: unknown) => boolean
          }
        | undefined
    } = {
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
        willDisposeListeners: listeners,
        isDisposed() {
          return m.disposed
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
    registerHoverProvider: () => ({ dispose: () => undefined }),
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
})
