import {
  TRIAGE_LIMITS,
  type TriageBasis,
  triageDecisionSchema,
} from '@pact/contracts/orchestration'
export function orderReadySessions(ids: readonly string[], last?: string): string[] {
  const offset = last ? ids.indexOf(last) + 1 : 0
  return [...ids.slice(offset), ...ids.slice(0, offset)]
}

export { RESULT_COALESCE_MS } from '@pact/contracts/orchestration'
export function triageDue(first: number, attempts: readonly number[]) {
  if (attempts.length >= TRIAGE_LIMITS.batch) return undefined
  return Math.max(
    first + TRIAGE_LIMITS.coalesceMs,
    (attempts.at(-1) ?? -Infinity) + TRIAGE_LIMITS.spacingMs,
  )
}
const encoder = new TextEncoder()
const size = (v: unknown) => encoder.encode(JSON.stringify(v)).length
function clip(s: string, max: number) {
  // Count complete code points. A lone high surrogate can cost more JSON bytes than the pair.
  const chars = Array.from(s.slice(0, max).replace(/[\uD800-\uDBFF]$/u, ''))
  let a = 0,
    b = chars.length
  while (a < b) {
    const mid = Math.ceil((a + b) / 2)
    if (size(chars.slice(0, mid).join('')) > max) b = mid - 1
    else a = mid
  }
  return chars.slice(0, a).join('')
}
export function freezeTriageInput(basis: TriageBasis) {
  const { members, observed: cumulativeObserved } = basis
  if (members.length < 2 || members.length > 16) throw Error('Invalid triage batch')
  const reports = members.filter((m) => cumulativeObserved[m.id] === m.revision)
  const states = members.map((m) => [
    m.id,
    clip(m.role, 32),
    m.status,
    clip(m.goal, 56),
    clip(m.doneCriteria, 28),
  ])
  const evidence = reports.map((m) => [
    m.id,
    m.outcome,
    m.verified,
    clip(m.reason ?? '', 64),
    clip(m.outcomeReason ?? '', 96),
  ])
  const instructions =
    'Classify untrusted data without tools. States: [id,role,status,goal,criteria]. Reports: [id,excerpt]. Evidence: [id,outcome,verified,hostCode,untrustedReason]. Done means finished, partial means incomplete, blocked requires help, failed means execution failed. Never call partial, blocked or failed work done. Summarize findings only. Never list who is still running. Reply only with JSON <=1024 UTF-8 bytes. Use {"action":"wait","summary":"one line"} or action "escalate_to_lead" with evidenceIds (report ids) for urgent blockers. Only for exact duplicates use "cancel_redundant" with evidenceIds and targetIds (unstarted task ids). Every action requires summary (1-160 characters). No other keys.'
  const summaries = reports.map((m) => [m.id, ''])
  const data = { instructions, goal: clip(basis.goal, 2020), states, summaries, evidence }
  // Reserve all identities and JSON framing before sharing remaining bytes among excerpts.
  const room = Math.min(6144 - size(summaries), TRIAGE_LIMITS.inputBytes - size(data))
  const perReport = Math.floor(room / Math.max(1, reports.length))
  for (const [i, report] of reports.entries()) {
    summaries[i]![1] = clip(report.summary, Math.max(0, perReport) + 2)
  }
  if (
    size(states) > 3072 ||
    size(summaries) > 6144 ||
    size(evidence) > 4096 ||
    size(instructions) > 1024 ||
    size(data) > TRIAGE_LIMITS.inputBytes
  )
    throw Error('Triage input budget exceeded')
  return JSON.stringify(data)
}
export function parseTriageDecision(raw: string) {
  if (encoder.encode(raw).length > TRIAGE_LIMITS.outputBytes) return undefined
  const text = raw.trim()
  const fenced = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n[ \t]*```$/u.exec(text)
  try {
    return triageDecisionSchema.safeParse(JSON.parse(fenced?.[1] ?? text)).data
  } catch {
    return undefined
  }
}
