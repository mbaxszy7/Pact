declare module 'monaco-editor/editor/contrib/hover/browser/hoverContribution.js' {}
declare module 'monaco-editor/editor/contrib/gotoSymbol/browser/goToCommands.js' {}
declare module 'monaco-editor/editor/contrib/gotoSymbol/browser/link/goToDefinitionAtPosition.js' {}
declare module 'monaco-editor/editor/standalone/browser/referenceSearch/standaloneReferenceSearch.js' {}
declare module 'monaco-editor/editor/contrib/stickyScroll/browser/stickyScrollContribution.js' {}
declare module 'monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter.js' {}
declare module 'monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js' {}

declare module 'monaco-editor/editor/common/services/resolverService.js' {
  export const ITextModelService: unknown
}

declare module 'monaco-editor/editor/standalone/browser/standaloneServices.js' {
  export interface MonacoTextModelReference {
    readonly object: {
      readonly textEditorModel: import('monaco-editor/editor/editor.api.js').editor.ITextModel
      dispose(): void
    }
    dispose(): void
  }
  export interface MonacoTextModelService {
    createModelReference(
      resource: import('monaco-editor/editor/editor.api.js').Uri,
    ): Promise<MonacoTextModelReference>
  }
  export const StandaloneServices: {
    get(serviceId: unknown): MonacoTextModelService
  }
}
