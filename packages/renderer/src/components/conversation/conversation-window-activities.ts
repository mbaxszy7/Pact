import type {
  ConversationObservation,
  ConversationPageActivity,
  ConversationSnapshot,
} from '@pact/contracts'

import { CONVERSATION_WORK_LOG_ITEMS } from '@pact/contracts'

export interface ActivityBodySource {
  activityId: string
  revision: number
  bodyBytes: number
  preview: string
  previewChars: number
}

export interface ExpandedActivityBody {
  activityId: string
  revision: number
  text: string
  loading: boolean
  error?: string | undefined
}

export type LoadMoreActivityBody = (source: ActivityBodySource) => void

export const MAX_RESIDENT_ACTIVITY_SEGMENTS = 6

export function activitySegmentKey(runId: string, segmentOrdinal: number): string {
  return `${runId}:${segmentOrdinal}`
}

export interface ResidentActivitySegment {
  readonly key: string
  readonly runId: string
  readonly segmentOrdinal: number
  readonly manual?: true | undefined
  readonly truncated: boolean
  readonly observation: ConversationObservation
  readonly lastUsedAt: number
}

export type ActivityMetaMap = Record<
  string,
  Extract<ConversationPageActivity, { kind: 'oversized' }>
>
export type ActivityBodyResyncMap = Record<string, true>

export function collectActiveProtectedSegmentKeys(
  runs: readonly ConversationSnapshot['runs'][number][],
  latestRun?: ConversationSnapshot['runs'][number],
): Set<string> {
  const keys = new Set<string>()
  const addIfActive = (run: ConversationSnapshot['runs'][number] | undefined): void => {
    if (!run || !['starting', 'running', 'recovering'].includes(run.status)) return
    keys.add(activitySegmentKey(run.id, run.steerSummary?.activeSegmentOrdinal ?? 0))
  }
  addIfActive(latestRun)
  for (const run of runs) addIfActive(run)
  return keys
}

export function pruneResidentActivityState(input: {
  activities: readonly ConversationSnapshot['activities'][number][]
  activityMeta: ActivityMetaMap
  activityBodyResync: ActivityBodyResyncMap
  activitySegments: Record<string, ResidentActivitySegment>
  retainedRunIds: ReadonlySet<string>
  protectedSegmentKey?: string | undefined
  protectedSegmentKeys?: ReadonlySet<string> | undefined
}): {
  activities: ConversationSnapshot['activities']
  activityMeta: ActivityMetaMap
  activityBodyResync: ActivityBodyResyncMap
  activitySegments: Record<string, ResidentActivitySegment>
} {
  const validSegments = Object.values(input.activitySegments).filter((seg) =>
    input.retainedRunIds.has(seg.runId),
  )
  let keptSegments = validSegments
  if (validSegments.length > MAX_RESIDENT_ACTIVITY_SEGMENTS) {
    const protectedSet = new Set<string>(input.protectedSegmentKeys)
    if (input.protectedSegmentKey) protectedSet.add(input.protectedSegmentKey)
    for (const seg of validSegments) {
      if (seg.manual) protectedSet.add(seg.key)
    }
    const protectedSegs = validSegments
      .filter((seg) => protectedSet.has(seg.key))
      .toSorted((a, b) => {
        if (a.key === input.protectedSegmentKey) return -1
        if (b.key === input.protectedSegmentKey) return 1
        if (Boolean(a.manual) !== Boolean(b.manual)) return a.manual ? -1 : 1
        return b.lastUsedAt - a.lastUsedAt
      })
      .slice(0, MAX_RESIDENT_ACTIVITY_SEGMENTS)
    const keptKeySet = new Set(protectedSegs.map((seg) => seg.key))
    const remainingSlots = MAX_RESIDENT_ACTIVITY_SEGMENTS - protectedSegs.length
    const others =
      remainingSlots > 0
        ? validSegments
            .filter((seg) => !keptKeySet.has(seg.key))
            .toSorted((a, b) => b.lastUsedAt - a.lastUsedAt)
            .slice(0, remainingSlots)
        : []
    keptSegments = [...protectedSegs, ...others]
  }
  const segmentMap: Record<string, ResidentActivitySegment> = {}
  for (const seg of keptSegments) {
    segmentMap[seg.key] = seg
  }
  const bySegment = new Map<string, ConversationSnapshot['activities'][number][]>()
  for (const activity of input.activities) {
    const key = activitySegmentKey(activity.runId, activity.segmentOrdinal ?? 0)
    if (!segmentMap[key]) continue
    const list = bySegment.get(key)
    if (list) list.push(activity)
    else bySegment.set(key, [activity])
  }
  const retainedActivities: ConversationSnapshot['activities'][number][] = []
  for (const [key, list] of bySegment) {
    const sorted = list.toSorted((a, b) => a.sequence - b.sequence)
    const bounded = sorted.slice(-CONVERSATION_WORK_LOG_ITEMS)
    if (sorted.length > bounded.length && segmentMap[key]) {
      segmentMap[key] = { ...segmentMap[key], truncated: true }
    }
    retainedActivities.push(...bounded)
  }
  retainedActivities.sort((a, b) => a.sequence - b.sequence)
  const retainedActivityIds = new Set(retainedActivities.map((activity) => activity.id))
  return {
    activities: retainedActivities,
    activityMeta: Object.fromEntries(
      Object.entries(input.activityMeta).filter(([id]) => retainedActivityIds.has(id)),
    ),
    activityBodyResync: Object.fromEntries(
      Object.entries(input.activityBodyResync).filter(([id]) => retainedActivityIds.has(id)),
    ),
    activitySegments: segmentMap,
  }
}
