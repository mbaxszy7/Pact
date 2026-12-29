import type { TranscriptScrollDiagnosticInput, TranscriptScrollTraceEntry } from '@pact/contracts'

import { fields, integer, optional, oneOf, uuid } from './guards'

const anomalyKind = oneOf(
  'unexplained_upward_scroll',
  'anchor_visual_jump',
  'virtual_index_leap',
  'virtual_dom_desync',
  'manual_dump',
)
const modeKind = oneOf(
  'follow_tail',
  'reading',
  'window_slide',
  'prepend_older',
  'gap_or_visibility',
  'target_converge',
)
const direction = oneOf('older', 'newer')
const traceOp = oneOf(
  'session_init',
  'settle_tail',
  'wheel',
  'key',
  'pointer',
  'scroll',
  'item_resize',
  'item_resize_skip',
  'window_slide_render',
  'window_commit',
  'layout_commit',
  'layout_clamp_reconcile',
  'layout_window_slide',
  'layout_prepend_older',
  'layout_gap_restore',
  'layout_follow_tail',
  'container_resize',
  'mode_change',
  'page_req',
  'visibility',
)

const px = integer(-100_000_000, 100_000_000)
const index = integer(-1, 1_000_000)
const count = integer(0, 1_000_000)
const entry = fields<TranscriptScrollTraceEntry>({
  dt: integer(-600_000, 600_000),
  op: traceOp,
  m: modeKind,
  d: optional(direction),
  top: px,
  vOff: px,
  sh: px,
  ch: count,
  r0: index,
  r1: index,
  idx: optional(index),
  seq: optional(index),
  aSeq: optional(index),
  aOff: optional(px),
  oSz: optional(count),
  nSz: optional(count),
  dSz: optional(px),
  fl: optional(integer(0, 1023)),
})
export const scrollDiagnostic = fields<TranscriptScrollDiagnosticInput>({
  sessionId: optional(uuid),
  kind: anomalyKind,
  mode: modeKind,
  dir: optional(direction),
  top: px,
  prevTop: px,
  vOff: px,
  sh: px,
  prevSh: px,
  ch: count,
  listOff: count,
  msgs: count,
  rows: count,
  oldSeq: index,
  newSeq: index,
  r0: index,
  r1: index,
  aIdx: index,
  aSeq: index,
  aExpOff: optional(px),
  aActOff: optional(px),
  unmeasAbove: count,
  dropped: count,
  trace: (value) =>
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= 10 &&
    Array.from(value).every(entry),
})
