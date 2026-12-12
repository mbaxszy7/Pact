import type { ReactNode } from 'react'

import { useI18n } from '../../i18n/LocaleProvider'
import { PanelErrorBoundary } from './ConversationErrorBoundary'
import { SideChatStage } from './SideChatStage'

export type ContextInspectorTab =
  | 'plan'
  | 'sidechats'
  | 'changes'
  | 'file'
  | 'settings'
  | 'specialist'
  | 'worktree'

export interface ContextInspectorProps {
  activeTab: ContextInspectorTab
  sessionId?: string | undefined
  inspectorOpen?: boolean | undefined
  onClosePanel?: (() => void) | undefined
  planAvailable: boolean
  onPlanHostRef: (element: HTMLDivElement | null) => void
  sideChatsMounted: boolean
  sideChatsHostRef: React.RefObject<HTMLDivElement | null>
  sideChatsPanel?: ReactNode
  sideChatsResetKey?: string | undefined
  changesPanel?: ReactNode
  filePanel?: ReactNode
  settingsPanel?: ReactNode
  specialistPanel?: ReactNode
  specialistResetKey?: string | undefined
  worktreePanel?: ReactNode
  worktreeResetKey?: string | undefined
  changesResetKey?: string | undefined
  fileResetKey?: string | undefined
  changesStageKey?: string | undefined
  fileStageKey?: string | undefined
}

/**
 * Unified right-side floating ContextInspector providing dual DOM keep-alive hosts
 * for Plan and Side Chats while isolating each inspector tab in its own PanelErrorBoundary.
 */
export function ContextInspector({
  activeTab,
  sessionId,
  inspectorOpen = true,
  onClosePanel,
  planAvailable,
  onPlanHostRef,
  sideChatsMounted,
  sideChatsHostRef,
  sideChatsPanel,
  sideChatsResetKey,
  changesPanel,
  filePanel,
  settingsPanel,
  specialistPanel,
  specialistResetKey,
  worktreePanel,
  worktreeResetKey,
  changesResetKey,
  fileResetKey,
  changesStageKey,
  fileStageKey,
}: ContextInspectorProps): React.JSX.Element {
  const { t } = useI18n()
  const scopePrefix = `${sessionId ?? ''}:${inspectorOpen ? 'open' : 'closed'}`
  return (
    <section
      className="flex h-full min-h-0 flex-col bg-surface text-primary"
      data-context-inspector
      data-active-tab={activeTab}
      aria-label={t('workspace.inspector.aria')}
    >
      <div className="relative min-h-0 flex-1 overflow-hidden">
        {planAvailable ? (
          <div
            ref={onPlanHostRef}
            data-inspector-pane="plan"
            className="h-full min-h-0"
            hidden={activeTab !== 'plan'}
            inert={activeTab !== 'plan'}
            aria-hidden={activeTab !== 'plan'}
          />
        ) : null}

        {sideChatsMounted && sideChatsPanel ? (
          <div
            ref={sideChatsHostRef}
            data-inspector-pane="sidechats"
            className="h-full min-h-0"
            hidden={activeTab !== 'sidechats'}
            inert={activeTab !== 'sidechats'}
            aria-hidden={activeTab !== 'sidechats'}
          >
            <PanelErrorBoundary
              resetKey={`${scopePrefix}:sidechats:${sideChatsResetKey ?? ''}`}
              onClosePanel={onClosePanel}
            >
              {sideChatsPanel}
            </PanelErrorBoundary>
          </div>
        ) : null}

        {changesPanel ? (
          <div
            data-inspector-pane="changes"
            className="h-full min-h-0 bg-surface"
            hidden={activeTab !== 'changes'}
            inert={activeTab !== 'changes'}
            aria-hidden={activeTab !== 'changes'}
          >
            <PanelErrorBoundary
              resetKey={`${scopePrefix}:changes:${changesResetKey ?? changesStageKey ?? ''}`}
              onClosePanel={onClosePanel}
            >
              {changesStageKey ? (
                <SideChatStage stageKey={changesStageKey} depth={2}>
                  {changesPanel}
                </SideChatStage>
              ) : (
                changesPanel
              )}
            </PanelErrorBoundary>
          </div>
        ) : null}

        {filePanel ? (
          <div
            data-inspector-pane="file"
            className="h-full min-h-0 bg-surface"
            hidden={activeTab !== 'file'}
            inert={activeTab !== 'file'}
            aria-hidden={activeTab !== 'file'}
          >
            <PanelErrorBoundary
              resetKey={`${scopePrefix}:file:${fileResetKey ?? fileStageKey ?? ''}`}
              onClosePanel={onClosePanel}
            >
              {fileStageKey ? (
                <SideChatStage stageKey={fileStageKey} depth={2}>
                  {filePanel}
                </SideChatStage>
              ) : (
                filePanel
              )}
            </PanelErrorBoundary>
          </div>
        ) : null}

        {settingsPanel ? (
          <div
            data-inspector-pane="settings"
            className="h-full min-h-0 bg-surface"
            hidden={activeTab !== 'settings'}
            inert={activeTab !== 'settings'}
            aria-hidden={activeTab !== 'settings'}
          >
            <PanelErrorBoundary resetKey={`${scopePrefix}:settings`} onClosePanel={onClosePanel}>
              {settingsPanel}
            </PanelErrorBoundary>
          </div>
        ) : null}

        {specialistPanel ? (
          <div
            data-inspector-pane="specialist"
            className="h-full min-h-0 bg-surface"
            hidden={activeTab !== 'specialist'}
            inert={activeTab !== 'specialist'}
            aria-hidden={activeTab !== 'specialist'}
          >
            <PanelErrorBoundary
              resetKey={`${scopePrefix}:specialist:${specialistResetKey ?? ''}`}
              onClosePanel={onClosePanel}
            >
              {specialistPanel}
            </PanelErrorBoundary>
          </div>
        ) : null}

        {worktreePanel ? (
          <div
            data-inspector-pane="worktree"
            className="h-full min-h-0 bg-surface"
            hidden={activeTab !== 'worktree'}
            inert={activeTab !== 'worktree'}
            aria-hidden={activeTab !== 'worktree'}
          >
            <PanelErrorBoundary
              resetKey={`${scopePrefix}:worktree:${worktreeResetKey ?? ''}`}
              onClosePanel={onClosePanel}
            >
              {worktreePanel}
            </PanelErrorBoundary>
          </div>
        ) : null}
      </div>
    </section>
  )
}
