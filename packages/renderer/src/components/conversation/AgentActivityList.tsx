import {
  AlertTriangle,
  BookOpen,
  Brain,
  Check,
  ChevronRight,
  ChevronUp,
  FileText,
  LoaderCircle,
  Pencil,
  Search,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react'
import { useEffect, useId, useMemo, useRef, useState } from 'react'

import type { I18nRuntime } from '@pact/i18n'

import {
  CONVERSATION_WORK_LOG_ITEMS,
  type AgentActivity,
  type ConversationPageActivity,
  type RunProgressStep,
  type RuntimeAgentId,
  type WorkLogSegmentSummary,
} from '@pact/contracts'

import type { ExpandedActivityBody, LoadMoreActivityBody } from './conversation-window'
import type { SkillDocumentTarget } from './SkillDocumentPanel'

import { useI18n } from '../../i18n/LocaleProvider'
import { speakerForegroundClass, speakerLineClass } from './conversation-view-helpers'
import { LargeActivityPreview } from './LargeBodyPreview'
import { ArchivedRunProgressSteps } from './RunProgressChecklist'

const COLLAPSE_RETAIN_FALLBACK_MS = 260
const PACT_SKILL_LOADED_TOOL_NAME = 'pact:skill_loaded'

function parseLoadedPactSkillDetail(activity: AgentActivity): SkillDocumentTarget | undefined {
  if (activity.toolName !== PACT_SKILL_LOADED_TOOL_NAME || !activity.detail) return undefined
  try {
    const parsed: unknown = JSON.parse(activity.detail)
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !('scope' in parsed) ||
      !('name' in parsed) ||
      !('skillId' in parsed)
    ) {
      return undefined
    }
    const { scope, name, skillId } = parsed
    const contentHash =
      'contentHash' in parsed &&
      typeof parsed.contentHash === 'string' &&
      /^[a-f0-9]{64}$/u.test(parsed.contentHash)
        ? parsed.contentHash
        : undefined
    if (
      (scope === 'project' || scope === 'global') &&
      typeof name === 'string' &&
      name.length > 0 &&
      typeof skillId === 'string' &&
      skillId.length > 0
    ) {
      return {
        origin: 'universal',
        id: skillId,
        scope,
        name,
        ...(contentHash ? { expectedContentHash: contentHash } : {}),
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

type ToolGroupBucket = 'read' | 'search' | 'command' | 'edit'

export type WorkLogDisplayEntry =
  | {
      readonly kind: 'single'
      readonly key: string
      readonly activity: AgentActivity
    }
  | {
      readonly kind: 'group'
      readonly key: string
      readonly bucket: ToolGroupBucket
      readonly items: readonly AgentActivity[]
    }

const READ_TOOL_PATTERN =
  /\b(read|read_file|view_file|view_file_outline|view_code_item|cat|open_file|read_collaboration_source)\b/iu
const SEARCH_TOOL_PATTERN =
  /\b(grep|glob|search|find|grep_search|find_by_name|list_dir|ripgrep|web_search)\b/iu
const COMMAND_TOOL_PATTERN =
  /\b(bash|shell|exec|terminal|run_command|command_status|send_command_input)\b/iu
const EDIT_TOOL_PATTERN =
  /\b(edit|write|patch|replace|write_to_file|replace_file_content|multi_replace_file_content|apply_patch)\b/iu

function classifyToolBucket(activity: AgentActivity): ToolGroupBucket | null {
  if (activity.kind !== 'tool' || activity.toolName === PACT_SKILL_LOADED_TOOL_NAME) return null
  const probe = `${activity.toolName ?? ''} ${activity.title}`
  if (READ_TOOL_PATTERN.test(probe) || /^read\s/iu.test(activity.title)) return 'read'
  if (SEARCH_TOOL_PATTERN.test(probe) || /^(search|find|list)\s/iu.test(activity.title))
    return 'search'
  if (COMMAND_TOOL_PATTERN.test(probe) || /^(ran|run|running|execute)\s/iu.test(activity.title))
    return 'command'
  if (EDIT_TOOL_PATTERN.test(probe) || /^(edit|write|update|create)\s/iu.test(activity.title))
    return 'edit'
  return null
}

/**
 * Stateless O(N) projection (N <= 50) grouping consecutive completed tool calls of the same
 * semantic bucket while preserving reasoning entries and surfacing running/failed/interrupted
 * steps inline without folding them.
 */
export function groupWorkLogActivities(
  activities: readonly AgentActivity[],
): WorkLogDisplayEntry[] {
  const entries: WorkLogDisplayEntry[] = []
  let index = 0
  while (index < activities.length) {
    const current = activities[index]!
    const bucket = current.status === 'completed' ? classifyToolBucket(current) : null
    if (!bucket) {
      entries.push({ kind: 'single', key: current.id, activity: current })
      index += 1
      continue
    }
    const run: AgentActivity[] = [current]
    let nextIndex = index + 1
    while (nextIndex < activities.length) {
      const candidate = activities[nextIndex]!
      if (candidate.status !== 'completed' || classifyToolBucket(candidate) !== bucket) break
      run.push(candidate)
      nextIndex += 1
    }
    if (run.length >= 2) {
      entries.push({
        kind: 'group',
        key: `group:${bucket}:${run[0]!.id}:${run.at(-1)!.id}`,
        bucket,
        items: run,
      })
    } else {
      entries.push({ kind: 'single', key: current.id, activity: current })
    }
    index = nextIndex
  }
  return entries
}

/** Pure deterministic duration formatter (zero ambient Intl / toLocale*). */
export function formatWorkLogDuration(
  startedAt: string | undefined,
  endedAt: string | undefined,
  t: I18nRuntime['t'],
  nowMs?: number,
): string | undefined {
  if (!startedAt) return undefined
  const startMs = Date.parse(startedAt)
  if (!Number.isFinite(startMs)) return undefined
  const endMs = endedAt ? Date.parse(endedAt) : (nowMs ?? Date.now())
  if (!Number.isFinite(endMs)) return undefined
  const totalSeconds = Math.max(1, Math.round((endMs - startMs) / 1000))
  if (totalSeconds < 60) {
    return t('conversation.work_log.duration_seconds', { seconds: totalSeconds })
  }
  const minutes = Math.floor(totalSeconds / 60)
  const seconds = totalSeconds % 60
  if (seconds === 0) {
    return t('conversation.work_log.duration_minutes', { minutes })
  }
  return t('conversation.work_log.duration_minutes_seconds', { minutes, seconds })
}

function useLiveNowMs(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now())
  useEffect(() => {
    if (!active) return undefined
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return nowMs
}

function localizeActivityTitle(activity: AgentActivity, t: I18nRuntime['t']): string {
  if (activity.toolName === PACT_SKILL_LOADED_TOOL_NAME) {
    const parsed = parseLoadedPactSkillDetail(activity)
    return t('conversation.activity.skill_loaded', { name: parsed?.name ?? activity.title })
  }
  if (
    activity.toolName === 'background_task' ||
    activity.nativeId?.startsWith('background-task:')
  ) {
    if (activity.status === 'failed') return t('conversation.activity.background_task.failed')
    if (activity.status === 'interrupted') return t('conversation.activity.background_task.stopped')
    return t('conversation.activity.background_task.completed')
  }
  if (activity.kind === 'reasoning' && (!activity.title || activity.title === 'Reasoning')) {
    return t('conversation.work_log.thought_label')
  }
  return activity.title
}

function ToolKindIcon({
  activity,
  className = 'size-3.5 shrink-0',
}: {
  activity: AgentActivity
  className?: string
}): React.JSX.Element {
  if (activity.toolName === PACT_SKILL_LOADED_TOOL_NAME) {
    return <BookOpen aria-hidden="true" className={className} strokeWidth={1.75} />
  }
  if (activity.kind === 'reasoning') {
    return <Brain aria-hidden="true" className={className} strokeWidth={1.75} />
  }
  const bucket = classifyToolBucket(activity)
  if (bucket === 'read') {
    return <FileText aria-hidden="true" className={className} strokeWidth={1.75} />
  }
  if (bucket === 'search') {
    return <Search aria-hidden="true" className={className} strokeWidth={1.75} />
  }
  if (bucket === 'command') {
    return <Terminal aria-hidden="true" className={className} strokeWidth={1.75} />
  }
  if (bucket === 'edit') {
    return <Pencil aria-hidden="true" className={className} strokeWidth={1.75} />
  }
  return <Wrench aria-hidden="true" className={className} strokeWidth={1.75} />
}

function BucketIcon({
  bucket,
  className = 'size-3.5 shrink-0',
}: {
  bucket: ToolGroupBucket
  className?: string
}): React.JSX.Element {
  if (bucket === 'read')
    return <FileText aria-hidden="true" className={className} strokeWidth={1.75} />
  if (bucket === 'search')
    return <Search aria-hidden="true" className={className} strokeWidth={1.75} />
  if (bucket === 'command')
    return <Terminal aria-hidden="true" className={className} strokeWidth={1.75} />
  return <Pencil aria-hidden="true" className={className} strokeWidth={1.75} />
}

function WorkLogEntriesList({
  activities,
  autoExpandReasoning = false,
  oversizedActivities,
  expandedBody,
  onLoadMoreBody,
  onOpenSkillDocument,
}: {
  activities: readonly AgentActivity[]
  autoExpandReasoning?: boolean
  oversizedActivities?:
    | Record<string, Extract<ConversationPageActivity, { kind: 'oversized' }>>
    | undefined
  expandedBody?: ExpandedActivityBody | undefined
  onLoadMoreBody?: LoadMoreActivityBody | undefined
  onOpenSkillDocument?: ((skill: SkillDocumentTarget) => void) | undefined
}): React.JSX.Element {
  const entries = useMemo(() => groupWorkLogActivities(activities), [activities])
  return (
    <ul className="space-y-1 pb-1 pt-1.5">
      {entries.map((entry) =>
        entry.kind === 'group' ? (
          <GroupedToolRow
            key={entry.key}
            bucket={entry.bucket}
            items={entry.items}
            oversizedActivities={oversizedActivities}
            expandedBody={expandedBody}
            onLoadMoreBody={onLoadMoreBody}
            onOpenSkillDocument={onOpenSkillDocument}
          />
        ) : (
          <SingleActivityRow
            key={entry.key}
            activity={entry.activity}
            autoExpandReasoning={autoExpandReasoning}
            oversized={oversizedActivities?.[entry.activity.id]}
            expandedBody={expandedBody}
            onLoadMoreBody={onLoadMoreBody}
            onOpenSkillDocument={onOpenSkillDocument}
          />
        ),
      )}
    </ul>
  )
}

function GroupedToolRow({
  bucket,
  items,
  oversizedActivities,
  expandedBody,
  onLoadMoreBody,
  onOpenSkillDocument,
}: {
  bucket: ToolGroupBucket
  items: readonly AgentActivity[]
  oversizedActivities?:
    | Record<string, Extract<ConversationPageActivity, { kind: 'oversized' }>>
    | undefined
  expandedBody?: ExpandedActivityBody | undefined
  onLoadMoreBody?: LoadMoreActivityBody | undefined
  onOpenSkillDocument?: ((skill: SkillDocumentTarget) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const listId = useId()
  const groupLabel =
    bucket === 'read'
      ? t('conversation.work_log.group.read', { count: items.length })
      : bucket === 'search'
        ? t('conversation.work_log.group.search', { count: items.length })
        : bucket === 'command'
          ? t('conversation.work_log.group.command', { count: items.length })
          : t('conversation.work_log.group.edit', { count: items.length })

  return (
    <li className="min-w-0">
      <button
        type="button"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => setOpen((current) => !current)}
        className="flex min-h-6 w-full cursor-pointer items-center gap-2 rounded-control px-1.5 py-0.5 text-left text-caption text-secondary transition-colors hover:bg-surface-muted/75 hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
      >
        <BucketIcon bucket={bucket} className="size-3.5 shrink-0 text-tertiary" />
        <span className="min-w-0 truncate font-medium text-primary">{groupLabel}</span>
        <ChevronRight
          aria-hidden="true"
          className={`ml-auto size-3.5 shrink-0 text-tertiary transition-transform duration-150 ${open ? 'rotate-90' : ''}`}
          strokeWidth={1.8}
        />
      </button>
      {open ? (
        <ul id={listId} className="ml-4 mt-1 space-y-1 border-l border-border pl-2.5">
          {items.map((item) => (
            <SingleActivityRow
              key={item.id}
              activity={item}
              compact
              oversized={oversizedActivities?.[item.id]}
              expandedBody={expandedBody}
              onLoadMoreBody={onLoadMoreBody}
              onOpenSkillDocument={onOpenSkillDocument}
            />
          ))}
        </ul>
      ) : null}
    </li>
  )
}

function SingleActivityRow({
  activity,
  compact = false,
  autoExpandReasoning = false,
  oversized,
  expandedBody,
  onLoadMoreBody,
  onOpenSkillDocument,
}: {
  activity: AgentActivity
  compact?: boolean
  autoExpandReasoning?: boolean
  oversized?: Extract<ConversationPageActivity, { kind: 'oversized' }> | undefined
  expandedBody?: ExpandedActivityBody | undefined
  onLoadMoreBody?: LoadMoreActivityBody | undefined
  onOpenSkillDocument?: ((skill: SkillDocumentTarget) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const isFailed = activity.status === 'failed'
  const isReasoning = activity.kind === 'reasoning'
  const isLoadedSkillActivity = activity.toolName === PACT_SKILL_LOADED_TOOL_NAME
  const loadedSkill = isLoadedSkillActivity ? parseLoadedPactSkillDetail(activity) : undefined
  const canOpenLoadedSkill = Boolean(loadedSkill && onOpenSkillDocument)
  const hasDetail = isLoadedSkillActivity ? false : Boolean(oversized || activity.detail?.trim())
  const [detailOpen, setDetailOpen] = useState(
    !isLoadedSkillActivity &&
      ((!isFailed && Boolean(oversized)) || (autoExpandReasoning && isReasoning)),
  )
  const detailId = useId()
  const displayTitle = localizeActivityTitle(activity, t)

  const rowHeader = (
    <>
      {isFailed ? (
        <X
          aria-label={t('conversation.activity.status.failed')}
          className="size-3.5 shrink-0 text-status-danger-foreground"
          strokeWidth={2}
        />
      ) : activity.status === 'running' ? (
        <LoaderCircle
          aria-label={t('conversation.activity.status.running')}
          className="session-activity-spin size-3.5 shrink-0 text-focus"
          strokeWidth={1.8}
        />
      ) : activity.status === 'interrupted' ? (
        <Square
          aria-label={t('conversation.activity.status.stopped')}
          className="size-2.5 shrink-0 text-tertiary"
          strokeWidth={2}
        />
      ) : (
        <ToolKindIcon activity={activity} className="size-3.5 shrink-0 text-tertiary" />
      )}
      <span
        className={`min-w-0 truncate ${
          isFailed
            ? 'font-medium text-status-danger-foreground'
            : compact
              ? 'text-secondary'
              : 'font-medium text-primary'
        }`}
      >
        {displayTitle}
      </span>
      {hasDetail ? (
        <ChevronRight
          aria-hidden="true"
          className={`ml-auto size-3.5 shrink-0 text-tertiary transition-transform duration-150 ${detailOpen ? 'rotate-90' : ''}`}
          strokeWidth={1.8}
        />
      ) : canOpenLoadedSkill ? (
        <ChevronRight
          aria-hidden="true"
          className="ml-auto size-3.5 shrink-0 text-tertiary"
          strokeWidth={1.8}
        />
      ) : null}
    </>
  )

  return (
    <li
      data-pact-activity-id={activity.id}
      data-pact-activity-status={activity.status}
      className={
        isFailed
          ? 'min-w-0 rounded-lg border border-danger/30 bg-status-danger-muted/45 px-2 py-1'
          : 'min-w-0'
      }
    >
      {canOpenLoadedSkill && loadedSkill && onOpenSkillDocument ? (
        <button
          type="button"
          data-pact-skill-loaded={loadedSkill.name}
          onClick={() => onOpenSkillDocument(loadedSkill)}
          className="flex min-h-6 w-full cursor-pointer items-center gap-2 rounded-control px-1 py-0.5 text-left text-caption text-secondary transition-colors hover:bg-surface-muted/75 hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
        >
          {rowHeader}
        </button>
      ) : hasDetail ? (
        <button
          type="button"
          aria-expanded={detailOpen}
          aria-controls={detailId}
          onClick={() => setDetailOpen((current) => !current)}
          className={`flex min-h-6 w-full cursor-pointer items-center gap-2 rounded-control px-1 py-0.5 text-left text-caption transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
            isFailed ? 'hover:bg-status-danger-muted/60' : 'hover:bg-surface-muted/75'
          }`}
        >
          {rowHeader}
        </button>
      ) : (
        <div className="flex min-h-6 items-center gap-2 px-1 py-0.5 text-caption">{rowHeader}</div>
      )}
      {hasDetail && detailOpen ? (
        <div
          id={detailId}
          data-pact-thought-prose={isReasoning ? 'true' : undefined}
          className={
            isReasoning ? 'ml-5 mt-0.5 pb-1 pl-3 border-l border-border/75' : 'ml-5 mt-1 pb-0.5'
          }
        >
          {oversized && onLoadMoreBody ? (
            <LargeActivityPreview
              source={{
                activityId: activity.id,
                revision: oversized.activity.detailRevision,
                bodyBytes: oversized.detailBytes,
                preview: oversized.preview,
                previewChars: oversized.previewChars,
              }}
              expanded={expandedBody}
              onLoadMore={onLoadMoreBody}
            />
          ) : activity.detail ? (
            isReasoning ? (
              <p className="max-w-[66ch] text-[12.5px] leading-[1.62] whitespace-pre-wrap break-words text-tertiary">
                {activity.detail}
              </p>
            ) : (
              <div
                className={
                  isFailed
                    ? 'rounded-control border border-danger/25 bg-surface px-2.5 py-2 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-status-danger-foreground'
                    : 'rounded-control border border-border/70 bg-surface-muted/60 px-2.5 py-1.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap break-words text-secondary'
                }
              >
                {activity.detail}
              </div>
            )
          ) : null}
        </div>
      ) : null}
    </li>
  )
}

export interface MildLoopBreakerInline {
  readonly text: string
  readonly onDismiss: () => void
  readonly disabled?: boolean | undefined
}

export interface LiveActivityBarProps {
  activities: readonly AgentActivity[]
  agentId?: RuntimeAgentId | undefined
  startedAt?: string | undefined
  expanded: boolean
  onToggleExpanded: (next: boolean) => void
  loading?: boolean | undefined
  truncated?: boolean | undefined
  totalSteps?: number | undefined
  oversizedActivities?:
    | Record<string, Extract<ConversationPageActivity, { kind: 'oversized' }>>
    | undefined
  expandedBody?: ExpandedActivityBody | undefined
  onLoadMoreBody?: LoadMoreActivityBody | undefined
  onOpenSkillDocument?: ((skill: SkillDocumentTarget) => void) | undefined
  fallbackLabel?: string | undefined
  mildLoopBreaker?: MildLoopBreakerInline | undefined
}

/**
 * Calm single-line bottom live activity bar.
 * Defaults to collapsed; clicking the status line reveals live frameless thought prose and steps.
 */
export function LiveActivityBar({
  activities,
  agentId,
  startedAt,
  expanded,
  onToggleExpanded,
  loading = false,
  truncated = false,
  totalSteps,
  oversizedActivities,
  expandedBody,
  onLoadMoreBody,
  onOpenSkillDocument,
  fallbackLabel,
  mildLoopBreaker,
}: LiveActivityBarProps): React.JSX.Element {
  const { t } = useI18n()
  const [contentMounted, setContentMounted] = useState(expanded)
  const detailsId = useId()
  const nowMs = useLiveNowMs(true)

  useEffect(() => {
    if (expanded || !contentMounted) return undefined
    const timer = window.setTimeout(() => setContentMounted(false), COLLAPSE_RETAIN_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [expanded, contentMounted])

  const runningTool = activities.findLast(
    (activity) => activity.kind === 'tool' && activity.status === 'running',
  )
  const isThinking =
    activities.some((activity) => activity.kind === 'reasoning' && activity.status === 'running') ||
    activities.at(-1)?.kind === 'reasoning'

  const runningToolDetail =
    runningTool?.toolName === PACT_SKILL_LOADED_TOOL_NAME
      ? undefined
      : runningTool?.detail
          ?.split(/\r?\n/u)
          .find((line) => line.trim().length > 0)
          ?.trim()
  const runningToolTitle = runningTool ? localizeActivityTitle(runningTool, t) : undefined
  const statusText = runningTool
    ? classifyToolBucket(runningTool) === 'command' && runningToolDetail
      ? t('conversation.work_log.running_command', { command: runningToolDetail })
      : runningToolDetail && runningToolTitle && !runningToolTitle.includes(runningToolDetail)
        ? `${runningToolTitle} · ${runningToolDetail}`
        : (runningToolTitle ?? runningTool.title)
    : isThinking
      ? t('conversation.work_log.thinking')
      : (fallbackLabel ?? t('conversation.work_log.working'))

  const effectiveStartedAt = startedAt ?? activities[0]?.createdAt
  const elapsed = formatWorkLogDuration(effectiveStartedAt, undefined, t, nowMs)
  const accentClass = agentId ? speakerForegroundClass(agentId) : 'text-focus'
  const guideClass = agentId ? speakerLineClass(agentId) : 'border-border-strong'
  const canExpand = activities.length > 0
  const showContent = expanded || contentMounted

  return (
    <div
      data-pact-live-activity-bar
      aria-label={t('conversation.work_log.live_aria')}
      className="mt-1.5 flex flex-col gap-1.5 px-0.5"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5">
        <div className="relative inline-flex min-h-7 min-w-0 max-w-full items-center">
          <LoaderCircle
            aria-hidden="true"
            className={`pointer-events-none absolute inset-y-0 start-2 z-10 my-auto session-activity-spin size-3.5 shrink-0 ${accentClass}`}
            strokeWidth={1.9}
          />
          {canExpand ? (
            <button
              type="button"
              data-pact-live-activity-toggle
              aria-expanded={expanded}
              aria-controls={detailsId}
              onClick={() => {
                const next = !expanded
                if (next) setContentMounted(true)
                onToggleExpanded(next)
              }}
              className={`group inline-flex min-h-7 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-control py-1 pe-1.5 ps-7 text-left text-caption text-secondary transition-colors duration-150 hover:bg-surface-muted/80 hover:text-primary focus-visible:outline-2 focus-visible:outline-focus forced-colors:bg-transparent forced-colors:hover:bg-transparent ${
                expanded ? 'bg-surface-muted/55' : ''
              }`}
            >
              <span className="min-w-0 truncate font-medium text-primary">{statusText}</span>
              {elapsed ? (
                <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-tertiary transition-colors duration-150 group-hover:text-secondary">
                  {elapsed}
                </span>
              ) : null}
              <ChevronRight
                aria-hidden="true"
                className={`size-3.5 shrink-0 text-tertiary transition-[transform,rotate,color] duration-150 ease-out-pact group-hover:text-secondary ${expanded ? 'rotate-90' : ''}`}
                strokeWidth={1.8}
              />
            </button>
          ) : (
            <output className="inline-flex min-h-7 min-w-0 max-w-full items-center gap-1.5 py-1 pe-1.5 ps-7 text-caption text-secondary">
              <span className="min-w-0 truncate font-medium text-primary">{statusText}</span>
              {elapsed ? (
                <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-tertiary">
                  {elapsed}
                </span>
              ) : null}
            </output>
          )}
        </div>
        {mildLoopBreaker ? (
          <div
            data-pact-loop-breaker="warning"
            data-pact-loop-breaker-tier="mild"
            className="inline-flex min-w-0 max-w-full shrink items-center gap-1 text-caption text-tertiary"
          >
            <span aria-hidden="true">·</span>
            <output
              aria-live="polite"
              className="min-w-0 truncate tabular-nums text-secondary"
              title={mildLoopBreaker.text}
            >
              {mildLoopBreaker.text}
            </output>
            <button
              type="button"
              data-pact-breaker-ignore
              aria-label={t('conversation.breaker.ignore_aria')}
              title={t('conversation.breaker.ignore_aria')}
              disabled={mildLoopBreaker.disabled}
              onClick={mildLoopBreaker.onDismiss}
              className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-control text-tertiary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
            >
              <X aria-hidden="true" className="size-3" strokeWidth={1.85} />
            </button>
          </div>
        ) : null}
      </div>

      {canExpand ? (
        <div
          id={detailsId}
          className="agent-activity-reveal"
          data-expanded={expanded}
          aria-hidden={!expanded}
          inert={!expanded}
          onTransitionEnd={(event) => {
            if (
              !expanded &&
              event.target === event.currentTarget &&
              event.propertyName === 'grid-template-rows'
            ) {
              setContentMounted(false)
            }
          }}
        >
          {showContent ? (
            <div className={`ml-[14px] min-h-0 overflow-hidden border-l-2 pl-3 ${guideClass}`}>
              {loading && activities.length === 0 ? (
                <p className="py-1 text-caption text-tertiary">
                  {t('conversation.work_log.loading')}
                </p>
              ) : null}
              {truncated ? (
                <p className="pt-1 text-caption text-tertiary">
                  {totalSteps && totalSteps > CONVERSATION_WORK_LOG_ITEMS
                    ? t('conversation.work_log.latest_50_of_total', { total: totalSteps })
                    : t('conversation.work_log.latest_50')}
                </p>
              ) : null}
              <WorkLogEntriesList
                activities={activities}
                autoExpandReasoning
                oversizedActivities={oversizedActivities}
                expandedBody={expandedBody}
                onLoadMoreBody={onLoadMoreBody}
                onOpenSkillDocument={onOpenSkillDocument}
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}

export interface AgentActivityListProps {
  activities: AgentActivity[]
  summary?: WorkLogSegmentSummary | undefined
  segmentOrdinal?: number | undefined
  segmentOutcome?: 'completed' | 'stopped' | 'interrupted' | undefined
  active: boolean
  agentId?: RuntimeAgentId | undefined
  defaultExpanded?: boolean
  preserveExpanded?: boolean
  loading?: boolean | undefined
  error?: string | undefined
  onRetry?: (() => void) | undefined
  onExpandedChange?: ((expanded: boolean) => void) | undefined
  partial?: boolean
  truncationNotice?: string | undefined
  oversizedActivities?:
    | Record<string, Extract<ConversationPageActivity, { kind: 'oversized' }>>
    | undefined
  expandedBody?: ExpandedActivityBody | undefined
  onLoadMoreBody?: LoadMoreActivityBody | undefined
  onOpenSkillDocument?: ((skill: SkillDocumentTarget) => void) | undefined
  progressSteps?: readonly RunProgressStep[] | undefined
}

/**
 * Calm collapsible Work Log summary bar for completed, frozen, stopped, and interrupted segments
 * (and specialist inspector panels). Replaces the legacy 01..50 numbered wall completely.
 */
export function AgentActivityList({
  activities,
  summary,
  segmentOrdinal = 0,
  segmentOutcome = 'completed',
  active,
  agentId,
  defaultExpanded = false,
  preserveExpanded = false,
  loading = false,
  error,
  onRetry,
  onExpandedChange,
  truncationNotice,
  oversizedActivities,
  expandedBody,
  onLoadMoreBody,
  onOpenSkillDocument,
  progressSteps,
}: AgentActivityListProps): React.JSX.Element | null {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(defaultExpanded)
  const [contentMounted, setContentMounted] = useState(defaultExpanded)
  const wasActiveRef = useRef(active)
  const wasDefaultExpandedRef = useRef(defaultExpanded)
  const headerRef = useRef<HTMLButtonElement>(null)
  const detailsId = useId()
  const liveNowMs = useLiveNowMs(active)

  useEffect(() => {
    if (wasActiveRef.current && !active && !preserveExpanded) {
      setExpanded(false)
    }
    wasActiveRef.current = active
  }, [active, preserveExpanded])

  useEffect(() => {
    if (!wasDefaultExpandedRef.current && defaultExpanded) {
      setContentMounted(true)
      setExpanded(true)
    }
    wasDefaultExpandedRef.current = defaultExpanded
  }, [defaultExpanded])

  useEffect(() => {
    if (expanded || !contentMounted) return undefined
    const timer = window.setTimeout(() => setContentMounted(false), COLLAPSE_RETAIN_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [expanded, contentMounted])

  const hasProgressOnly = Boolean(!active && progressSteps && progressSteps.length > 0)
  if (!summary && activities.length === 0 && !loading && !error && !hasProgressOnly) {
    return null
  }

  const effectiveOrdinal = summary?.segmentOrdinal ?? segmentOrdinal
  const loadedToolCount = activities.filter((activity) => activity.kind === 'tool').length
  const toolSteps = summary?.toolSteps ?? loadedToolCount
  const effectiveStartedAt = summary?.startedAt ?? activities[0]?.createdAt
  const effectiveEndedAt = summary?.endedAt ?? (active ? undefined : activities.at(-1)?.updatedAt)
  const duration = formatWorkLogDuration(
    effectiveStartedAt,
    effectiveEndedAt,
    t,
    active ? liveNowMs : undefined,
  )

  const summaryLabel = (() => {
    if (!duration) {
      return t('conversation.work_log.show')
    }
    if (segmentOutcome === 'stopped') {
      return toolSteps > 0
        ? t('conversation.work_log.stopped_steps', { duration, count: toolSteps })
        : t('conversation.work_log.stopped_duration', { duration })
    }
    if (segmentOutcome === 'interrupted') {
      return toolSteps > 0
        ? t('conversation.work_log.interrupted_steps', { duration, count: toolSteps })
        : t('conversation.work_log.interrupted_duration', { duration })
    }
    if (effectiveOrdinal > 0) {
      return toolSteps > 0
        ? t('conversation.work_log.continued_steps', { duration, count: toolSteps })
        : t('conversation.work_log.continued_duration', { duration })
    }
    return toolSteps > 0
      ? t('conversation.work_log.worked_steps', { duration, count: toolSteps })
      : t('conversation.work_log.worked_duration', { duration })
  })()

  const guideBorderClass =
    segmentOutcome === 'stopped'
      ? 'border-border-strong'
      : segmentOutcome === 'interrupted'
        ? 'border-status-warning-foreground/35'
        : agentId
          ? speakerLineClass(agentId)
          : 'border-border-strong'

  const iconAccentClass =
    segmentOutcome === 'stopped'
      ? 'text-tertiary'
      : segmentOutcome === 'interrupted'
        ? 'text-status-warning-foreground'
        : agentId
          ? speakerForegroundClass(agentId)
          : 'text-secondary'

  const effectiveTruncationNotice =
    truncationNotice ??
    (summary && activities.length > 0 && summary.toolSteps > loadedToolCount
      ? summary.toolSteps > CONVERSATION_WORK_LOG_ITEMS
        ? t('conversation.work_log.latest_50_of_total', { total: summary.toolSteps })
        : t('conversation.work_log.latest_50')
      : undefined)

  const showContent = expanded || contentMounted

  return (
    <section
      data-pact-work-log-segment={effectiveOrdinal}
      className={`agent-activity border-l-2 pl-3 ${guideBorderClass}`}
      aria-label={t('conversation.activity.aria')}
    >
      <button
        ref={headerRef}
        className="group inline-flex min-h-7 max-w-full cursor-pointer items-center gap-2 rounded-control py-0.5 pr-1.5 text-left text-caption font-medium text-secondary transition-colors duration-150 hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
        type="button"
        aria-expanded={expanded}
        aria-controls={detailsId}
        onClick={() => {
          const next = !expanded
          if (next) setContentMounted(true)
          onExpandedChange?.(next)
          setExpanded(next)
        }}
      >
        {active ? (
          <LoaderCircle
            aria-hidden="true"
            className={`session-activity-spin size-3.5 shrink-0 ${iconAccentClass}`}
            strokeWidth={1.9}
          />
        ) : segmentOutcome === 'stopped' ? (
          <Square aria-hidden="true" className="size-3 shrink-0 text-tertiary" strokeWidth={2} />
        ) : segmentOutcome === 'interrupted' ? (
          <AlertTriangle
            aria-hidden="true"
            className="size-3.5 shrink-0 text-status-warning-foreground"
            strokeWidth={1.9}
          />
        ) : (
          <Check
            aria-hidden="true"
            className={`size-3.5 shrink-0 ${iconAccentClass}`}
            strokeWidth={2}
          />
        )}
        <span className="min-w-0 truncate tabular-nums">{summaryLabel}</span>
        <ChevronRight
          aria-hidden="true"
          className={`size-3.5 shrink-0 text-tertiary transition-transform duration-150 ease-out-pact group-hover:text-secondary ${expanded ? 'rotate-90' : ''}`}
          strokeWidth={1.8}
        />
      </button>

      <div
        id={detailsId}
        className="agent-activity-reveal"
        data-expanded={expanded}
        aria-hidden={!expanded}
        inert={!expanded}
        onTransitionEnd={(event) => {
          if (
            !expanded &&
            event.target === event.currentTarget &&
            event.propertyName === 'grid-template-rows'
          ) {
            setContentMounted(false)
          }
        }}
      >
        {showContent ? (
          <div className="min-h-0 overflow-hidden">
            {effectiveTruncationNotice ? (
              <p className="pt-1 text-caption text-tertiary">{effectiveTruncationNotice}</p>
            ) : null}
            {!active && progressSteps && progressSteps.length > 0 ? (
              <ArchivedRunProgressSteps steps={progressSteps} embedded />
            ) : null}
            {loading && activities.length === 0 ? (
              <div className="flex items-center gap-2 py-1.5 text-caption text-tertiary">
                <LoaderCircle
                  aria-hidden="true"
                  className={`session-activity-spin size-3.5 shrink-0 ${iconAccentClass}`}
                  strokeWidth={1.8}
                />
                <span>{t('conversation.work_log.loading')}</span>
              </div>
            ) : null}
            {error && activities.length === 0 ? (
              <div
                className="flex flex-wrap items-center gap-2 py-1 text-caption text-danger"
                role="alert"
              >
                <span>{error}</span>
                {onRetry ? (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="cursor-pointer font-medium text-primary hover:underline focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    {t('conversation.work_log.retry')}
                  </button>
                ) : null}
              </div>
            ) : null}
            {activities.length > 0 ? (
              <>
                <WorkLogEntriesList
                  activities={activities}
                  oversizedActivities={oversizedActivities}
                  expandedBody={expandedBody}
                  onLoadMoreBody={onLoadMoreBody}
                  onOpenSkillDocument={onOpenSkillDocument}
                />
                {!active ? (
                  <button
                    className="mt-1 flex min-h-7 w-full cursor-pointer items-center justify-between rounded-control px-1 text-caption text-tertiary transition-colors duration-150 hover:text-secondary focus-visible:outline-2 focus-visible:outline-focus"
                    type="button"
                    aria-label={t('conversation.activity.collapse_aria')}
                    aria-controls={detailsId}
                    aria-expanded={expanded}
                    onClick={() => {
                      headerRef.current?.focus({ preventScroll: true })
                      onExpandedChange?.(false)
                      setExpanded(false)
                    }}
                  >
                    <span>{t('conversation.activity.collapse')}</span>
                    <ChevronUp aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.8} />
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  )
}
