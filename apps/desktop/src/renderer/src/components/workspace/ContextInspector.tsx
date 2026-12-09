import type { ReactNode } from 'react'

import { useI18n } from '../../i18n/LocaleProvider'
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
  planAvailable: boolean
  onPlanHostRef: (element: HTMLDivElement | null) => void
  sideChatsMounted: boolean
  sideChatsHostRef: React.RefObject<HTMLDivElement | null>
  sideChatsPanel?: ReactNode
  changesPanel?: ReactNode
  filePanel?: ReactNode
  settingsPanel?: ReactNode
  specialistPanel?: ReactNode
  worktreePanel?: ReactNode
  changesStageKey?: string | undefined
  fileStageKey?: string | undefined
}

/**
 * Unified right-side floating ContextInspector providing dual DOM keep-alive hosts
 * for Plan and Side Chats while topbar controls switch the active view.
 */
export function ContextInspector({
  activeTab,
  planAvailable,
  onPlanHostRef,
  sideChatsMounted,
  sideChatsHostRef,
  sideChatsPanel,
  changesPanel,
  filePanel,
  settingsPanel,
  specialistPanel,
  worktreePanel,
  changesStageKey,
  fileStageKey,
}: ContextInspectorProps): React.JSX.Element {
  const { t } = useI18n()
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
            {sideChatsPanel}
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
            {changesStageKey ? (
              <SideChatStage stageKey={changesStageKey} depth={2}>
                {changesPanel}
              </SideChatStage>
            ) : (
              changesPanel
            )}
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
            {fileStageKey ? (
              <SideChatStage stageKey={fileStageKey} depth={2}>
                {filePanel}
              </SideChatStage>
            ) : (
              filePanel
            )}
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
            {settingsPanel}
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
            {specialistPanel}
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
            {worktreePanel}
          </div>
        ) : null}
      </div>
    </section>
  )
}
