import { AlertTriangle, Check, ChevronDown, ChevronRight, Sparkles, Square, X } from 'lucide-react'
import { useRef, useState } from 'react'

import {
  stripSpecialistOutcomeTag,
  type AgentActivity,
  type AgentRun,
  type ConversationMessage,
  type RoleDelegationSummary,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { AgentActivityList } from './AgentActivityList'
import { agentName, speakerCrestClasses } from './conversation-view-helpers'
import { MessageMarkdown, type ProjectFileTarget } from './MessageMarkdown'
import { outcomeBadgeMeta, ReadOnlyRepoChangedStrip } from './ParallelFanoutCard'

export interface SpecialistDetailPanelProps {
  readonly run: AgentRun
  readonly message?: ConversationMessage | undefined
  readonly delegation?: RoleDelegationSummary | undefined
  readonly activities: readonly AgentActivity[]
  readonly activitiesLoading?: boolean | undefined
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
  activitiesLoading = false,
  disabled = false,
  onClose,
  onOpenProjectFile,
  onStopSpecialist,
}: SpecialistDetailPanelProps): React.JSX.Element {
  const { t } = useI18n()
  const [stopping, setStopping] = useState(false)
  const [expandedBriefDelegationId, setExpandedBriefDelegationId] = useState<string | undefined>(
    undefined,
  )
  const [briefState, setBriefState] = useState<
    | { readonly delegationId: string; readonly status: 'loading' }
    | { readonly delegationId: string; readonly status: 'ready'; readonly brief: string | null }
    | { readonly delegationId: string; readonly status: 'error' }
    | undefined
  >(undefined)
  const briefRequestSeqRef = useRef(0)

  const delegationId = delegation?.id
  const hasBrief = Boolean(delegation?.hasBrief && delegationId)
  const briefExpanded = Boolean(delegationId && expandedBriefDelegationId === delegationId)

  const toggleBrief = (): void => {
    if (!delegationId || !hasBrief) return
    if (briefExpanded) {
      setExpandedBriefDelegationId(undefined)
      return
    }
    setExpandedBriefDelegationId(delegationId)
    if (briefState?.delegationId === delegationId && briefState.status === 'ready') return
    if (typeof window.pact?.getConversation !== 'function') {
      setBriefState({ delegationId, status: 'error' })
      return
    }
    const seq = (briefRequestSeqRef.current += 1)
    setBriefState({ delegationId, status: 'loading' })
    void (async () => {
      try {
        const res = await window.pact.getConversation({
          scope: 'delegation-brief',
          sessionId: run.sessionId,
          delegationId,
        })
        if (briefRequestSeqRef.current !== seq) return
        if (res.ok && res.value.scope === 'delegation-brief') {
          setBriefState({ delegationId, status: 'ready', brief: res.value.brief })
        } else {
          setBriefState({ delegationId, status: 'error' })
        }
      } catch {
        if (briefRequestSeqRef.current === seq) {
          setBriefState({ delegationId, status: 'error' })
        }
      }
    })()
  }

  const active = ACTIVE_RUN_STATUSES.has(run.status)
  const slug = run.roleSlug ?? delegation?.targetRoleSlug ?? run.agentId
  const crestLabel = run.roleSlug
    ? `@${run.roleSlug}`
    : delegation?.targetRoleSlug
      ? `@${delegation.targetRoleSlug}`
      : (run.roleDisplayName ?? agentName(run.agentId))
  const isCleanBrief = run.contextMode === 'clean_brief'
  const rawContent = message?.content?.trim() ?? ''
  const content = rawContent ? stripSpecialistOutcomeTag(rawContent).trim() : ''
  const completedOutcome =
    !active && run.status === 'completed' ? outcomeBadgeMeta(delegation?.outcomeKind, t) : undefined
  const activeBriefState = briefState?.delegationId === delegationId ? briefState : undefined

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
            {completedOutcome ? (
              <span
                data-pact-specialist-outcome={delegation?.outcomeKind ?? 'verified'}
                className={`inline-flex items-center gap-1 rounded-pill px-2 py-0.5 text-[11px] font-medium ${completedOutcome.className}`}
              >
                {completedOutcome.icon === 'check' ? (
                  <Check aria-hidden="true" className="size-3 shrink-0" strokeWidth={2.2} />
                ) : (
                  <AlertTriangle aria-hidden="true" className="size-3 shrink-0" strokeWidth={2} />
                )}
                <span>{completedOutcome.label}</span>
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
          <div className="space-y-1.5">
            {hasBrief ? (
              <h3 className="text-[11px] font-medium tracking-wide text-tertiary uppercase">
                {t('conversation.specialist_pane.brief_heading')}
              </h3>
            ) : null}
            <div className="overflow-hidden rounded-control border border-border/75 bg-surface-raised">
              <div className="px-3 py-2 text-caption leading-relaxed text-secondary">
                {delegation.goal}
              </div>
              {hasBrief ? (
                <>
                  <button
                    type="button"
                    data-pact-specialist-brief-toggle
                    aria-expanded={briefExpanded}
                    onClick={toggleBrief}
                    className="flex w-full cursor-pointer items-center justify-between border-t border-border/70 px-3 py-1.5 text-[11.5px] font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    <span>
                      {briefExpanded
                        ? t('conversation.specialist_pane.collapse_brief')
                        : t('conversation.specialist_pane.expand_brief')}
                    </span>
                    {briefExpanded ? (
                      <ChevronDown aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    ) : (
                      <ChevronRight aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    )}
                  </button>
                  {briefExpanded ? (
                    <div
                      data-pact-specialist-brief-body
                      className="max-h-56 overflow-y-auto border-t border-border/70 bg-code-surface px-3 py-2 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-secondary"
                    >
                      {activeBriefState?.status === 'loading'
                        ? t('conversation.specialist_pane.brief_loading')
                        : activeBriefState?.status === 'ready' && activeBriefState.brief
                          ? activeBriefState.brief
                          : t('conversation.specialist_pane.brief_unavailable')}
                    </div>
                  ) : null}
                </>
              ) : null}
            </div>
          </div>
        ) : null}

        {delegation?.repoModifiedPaths?.length || (delegation?.repoModifiedCount ?? 0) > 0 ? (
          <div className="overflow-hidden rounded-control border border-status-warning/35">
            <ReadOnlyRepoChangedStrip
              paths={delegation?.repoModifiedPaths ?? []}
              totalCount={delegation?.repoModifiedCount}
            />
          </div>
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
              {activitiesLoading
                ? t('conversation.specialist_pane.loading_steps')
                : active
                  ? t('conversation.specialist_pane.no_steps')
                  : t('conversation.specialist_pane.no_steps_completed')}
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
