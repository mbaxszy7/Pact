import type * as monaco from 'monaco-editor/editor/editor.api.js'

import { lazy } from 'react'

import type { FileLocation } from '../project-file/file-location'
import type { DiffHunkState, ProjectDiffViewerHandle } from '../project-file/ProjectCodeViewer'

export type CodeReviewViewerShellProps =
  | {
      readonly mode: 'diff'
      readonly path: string
      readonly before: string
      readonly after: string
      readonly beforeContentHash: string | undefined
      readonly afterContentHash: string | undefined
      readonly language: string
      readonly renderSideBySide: boolean
      readonly hideUnchangedRegions: boolean
      readonly refreshToken: number
      readonly location: FileLocation | undefined
      readonly openRequest: unknown
      readonly suppressAutoScroll: boolean
      readonly viewerRef: React.RefObject<ProjectDiffViewerHandle | null>
      readonly onHunkStateChange: (state: DiffHunkState) => void
      readonly onLineChanges: (changes: readonly monaco.editor.ILineChange[]) => void
      readonly enableCodeIntelligence?: boolean | undefined
      readonly onCursorPositionChange?:
        | ((position: { line: number; column: number }) => void)
        | undefined
      readonly onDiffEditorReady: (
        diffEditor: monaco.editor.IStandaloneDiffEditor | undefined,
      ) => void
      readonly onCreateComment:
        | ((selection: { startLine: number; endLine: number }) => void)
        | undefined
      readonly overlay: React.ReactNode
    }
  | {
      readonly mode: 'file'
      readonly path: string
      readonly content: string
      readonly contentHash: string | undefined
      readonly language: string
      readonly location: FileLocation | undefined
      readonly openRequest: unknown
      readonly suppressAutoScroll: boolean
      readonly enableCodeIntelligence?: boolean | undefined
      readonly onCursorPositionChange?:
        | ((position: { line: number; column: number }) => void)
        | undefined
      readonly onEditorReady: (editor: monaco.editor.IStandaloneCodeEditor | undefined) => void
      readonly onCreateComment:
        | ((selection: { startLine: number; endLine: number }) => void)
        | undefined
      readonly overlay: React.ReactNode
    }

let viewerModuleInFlight: Promise<typeof import('../project-file/ProjectCodeViewer')> | undefined

function loadViewerModule(): Promise<typeof import('../project-file/ProjectCodeViewer')> {
  if (viewerModuleInFlight) return viewerModuleInFlight
  const pending = import('../project-file/ProjectCodeViewer').catch((error: unknown) => {
    if (viewerModuleInFlight === pending) viewerModuleInFlight = undefined
    throw error
  })
  viewerModuleInFlight = pending
  return pending
}

function createCodeReviewViewerShell(
  module: typeof import('../project-file/ProjectCodeViewer'),
): (props: CodeReviewViewerShellProps) => React.JSX.Element {
  const { ProjectCodeViewer, ProjectDiffViewer } = module
  return function CodeReviewViewerShell(props: CodeReviewViewerShellProps): React.JSX.Element {
    if (props.mode === 'diff') {
      return (
        <ProjectDiffViewer
          path={props.path}
          before={props.before}
          after={props.after}
          beforeContentHash={props.beforeContentHash}
          afterContentHash={props.afterContentHash}
          language={props.language}
          renderSideBySide={props.renderSideBySide}
          hideUnchangedRegions={props.hideUnchangedRegions}
          refreshToken={props.refreshToken}
          location={props.location}
          openRequest={props.openRequest}
          suppressAutoScroll={props.suppressAutoScroll}
          enableCodeIntelligence={props.enableCodeIntelligence}
          viewerRef={props.viewerRef}
          onHunkStateChange={props.onHunkStateChange}
          onLineChanges={props.onLineChanges}
          onDiffEditorReady={props.onDiffEditorReady}
          onCursorPositionChange={props.onCursorPositionChange}
          onCreateComment={props.onCreateComment}
          overlay={props.overlay}
        />
      )
    }
    return (
      <ProjectCodeViewer
        path={props.path}
        content={props.content}
        contentHash={props.contentHash}
        language={props.language}
        location={props.location}
        openRequest={props.openRequest}
        suppressAutoScroll={props.suppressAutoScroll}
        enableCodeIntelligence={props.enableCodeIntelligence}
        onEditorReady={props.onEditorReady}
        onCursorPositionChange={props.onCursorPositionChange}
        onCreateComment={props.onCreateComment}
        overlay={props.overlay}
      />
    )
  }
}

// Single stable React.lazy shell keeps Monaco's React element type constant (never unmounting
// on first `onEditorReady` re-render) and eliminates Suspense flashes on `diff <-> file` switches.
export const LazyCodeReviewViewer = lazy(async () => ({
  default: createCodeReviewViewerShell(await loadViewerModule()),
}))
