import { Sparkles, Square, X } from 'lucide-react'
import { useState } from 'react'

import type {
  AgentActivity,
  AgentRun,
  ConversationMessage,
  RoleDelegationSummary,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { AgentActivityList } from './AgentActivityList'
import { agentName, speakerCrestClasses } from './conversation-view-helpers'
import { MessageMarkdown, type ProjectFileTarget } from './MessageMarkdown'

export interface SpecialistDetailPanelProps {
  readonly run: AgentRun
  readonly message?: ConversationMessage | undefined
  readonly delegation?: RoleDelegationSummary | undefined
  readonly activities: readonly AgentActivity[]
  readonly disabled?: boolean | undefined
  readonly onClose: () => void
  readonly onOpenProjectFile: (target: ProjectFileTarget) => void
  readonly onStopSpecialist?: ((runId: string) => Promise<boolean> | void) | undefined
}

const ACTIVE_RUN_STATUSES = new Set<AgentRun['status']>(['starting', 'running', 'recovering'])

/**
 * Right-pane inspector for one specialist run inside a parallel fan-out batch.
 * Renders inside Pact's existing ContextInspector without adding any topbar icon.
 */
export function SpecialistDetailPanel({
  run,
  message,
  delegation,
  activities,
  disabled = false,
  onClose,
  onOpenProjectFile,
  onStopSpecialist,
}: SpecialistDetailPanelProps): React.JSX.Element {
  const { t } = useI18n()
  const [stopping, setStopping] = useState(false)

  const active = ACTIVE_RUN_STATUSES.has(run.status)
  const slug = run.roleSlug ?? delegation?.targetRoleSlug ?? run.agentId
  const crestLabel = run.roleSlug
    ? `@${run.roleSlug}`
    : delegation?.targetRoleSlug
      ? `@${delegation.targetRoleSlug}`
      : (run.roleDisplayName ?? agentName(run.agentId))
  const isCleanBrief = run.contextMode === 'clean_brief'
  const content = message?.content?.trim() ?? ''

  const handleStop = (): void => {
    if (!onStopSpecialist || disabled || stopping) return
    setStopping(true)
    void Promise.resolve(onStopSpecialist(run.id)).finally(() => setStopping(false))
  }

  return (
    <section
      aria-label={t('conversation.specialist_pane.aria')}
      data-pact-specialist-panel={run.id}
      className="flex h-full min-h-0 flex-col bg-surface text-primary"
    >
      <header className="flex shrink-0 items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={`inline-flex h-5 shrink-0 items-center gap-1.5 rounded-pill px-2 text-[11.5px] font-medium ${speakerCrestClasses(run.agentId)}`}
            >
              <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
              <span>{crestLabel}</span>
            </span>
            {run.roleDisplayName && run.roleDisplayName !== crestLabel ? (
              <span className="truncate text-caption font-medium text-primary">
                {run.roleDisplayName}
              </span>
            ) : null}
          </div>
          {isCleanBrief || run.model ? (
            <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-tertiary">
              {isCleanBrief ? (
                <span className="inline-flex items-center gap-1 rounded-pill border border-border bg-surface-muted/70 px-2 py-0.5 text-secondary">
                  <Sparkles aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.75} />
                  <span>{t('conversation.context_mode.clean_on')}</span>
                </span>
              ) : null}
              {run.model ? (
                <span className="truncate font-mono text-[11px] text-tertiary">{run.model}</span>
              ) : null}
            </div>
          ) : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('conversation.specialist_pane.close_aria')}
          className="grid size-7 shrink-0 cursor-pointer place-items-center rounded-control text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          <X aria-hidden="true" className="size-4" strokeWidth={1.75} />
        </button>
      </header>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
        {delegation?.goal ? (
          <p className="rounded-control border border-border/75 bg-surface-raised px-3 py-2 text-caption leading-relaxed text-secondary">
            {delegation.goal}
          </p>
        ) : null}

        <div className="space-y-1.5">
          <h3 className="text-[11px] font-medium tracking-wide text-tertiary uppercase">
            {t('conversation.specialist_pane.steps_heading')}
          </h3>
          {activities.length > 0 ? (
            <AgentActivityList
              activities={[...activities]}
              active={active}
              agentId={run.agentId}
              defaultExpanded
              preserveExpanded
            />
          ) : (
            <p className="text-caption text-tertiary">
              {t('conversation.specialist_pane.no_steps')}
            </p>
          )}
        </div>

        <div className="space-y-1.5">
          <h3 className="text-[11px] font-medium tracking-wide text-tertiary uppercase">
            {t('conversation.specialist_pane.findings_heading')}
          </h3>
          {content ? (
            <MessageMarkdown
              content={content}
              streaming={message?.state === 'streaming'}
              onOpenProjectFile={onOpenProjectFile}
            />
          ) : (
            <p className="text-caption text-tertiary">
              {t('conversation.specialist_pane.no_findings')}
            </p>
          )}
        </div>
      </div>

      {active && onStopSpecialist ? (
        <footer className="shrink-0 border-t border-border px-4 py-2.5">
          <button
            type="button"
            data-pact-specialist-stop={run.id}
            disabled={disabled || stopping}
            onClick={handleStop}
            className="pact-pressable inline-flex h-8 w-full cursor-pointer items-center justify-center gap-1.5 rounded-control border border-danger/35 bg-status-danger-muted/70 px-3 text-caption font-medium text-status-danger-foreground transition-colors hover:bg-status-danger-muted focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
          >
            <Square aria-hidden="true" className="size-3 fill-current" />
            <span>{t('conversation.specialist_pane.stop_only', { slug })}</span>
          </button>
        </footer>
      ) : null}
    </section>
  )
}
