import { createHash } from 'node:crypto'
import { isAbsolute, relative, resolve, join } from 'node:path'

import {
  publicReportIdentity,
  readCiReportIdentity,
  readE2EJson,
  reportIdentityMarkdown,
  writeE2EReport,
} from './e2e-report.mjs'
import { isScriptEntry } from './script-entry.mjs'

// Exact business cases, independent of a candidate's mutable tags or test outcome.
export const realCases = [
  ...['codex', 'claude'].map((primary) => ({
    path: 'tests/e2e/collaboration-stage-roles-real.spec.ts',
    title: `real Primary ${primary} plans and reviews code while Secondary reviews the plan and implements`,
    tier: 'extended',
    scenario: 'collaboration',
  })),
  ...['codex', 'claude'].map((owner) => ({
    path: 'tests/e2e/collaboration-result-real.spec.ts',
    title: `real ${owner} retains an unchanged plan and settles its reply without implementation authority`,
    tier: 'extended',
    scenario: 'collaboration',
  })),
  {
    path: 'tests/e2e/skill-composer.spec.ts',
    title:
      'real Skill menu stays outside the Composer, dismisses, and preserves Pact command badges',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/skill-composer.spec.ts',
    title: 'real Skill menu keeps Plan at its original click position while native catalogs load',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/relay-information-real.spec.ts',
    title:
      'real Claude completes a confirmed user value and an already-answered release note without repeated questions',
    tier: 'extended',
    platforms: ['darwin'],
    scenario: 'additional-regression',
  },
  ...['codex_luna', 'claude_haiku_5_5'].map((target) => ({
    path: 'tests/e2e/relay-information-real.spec.ts',
    title: `real Relay ${target} preserves necessary information through Cancel and a fresh Send without inventing user questions`,
    tier: 'extended',
    platforms: ['darwin'],
    scenario: 'additional-regression',
  })),
  ...['codex_luna', 'claude_haiku_5_5'].map((target) => ({
    path: 'tests/e2e/relay-routing-benefit-real.spec.ts',
    title: `real Relay ${target} saves one source-author route correction against the legal default`,
    tier: 'extended',
    platforms: ['darwin'],
    scenario: 'routing',
  })),
  ...['codex_luna', 'claude_haiku_5_5'].map((target) => ({
    path: 'tests/e2e/relay-real-handoff.spec.ts',
    title: `real Relay ${target} compares Off and On through the fixed native reviewer`,
    tier: 'extended',
    platforms: ['darwin'],
    scenario: 'collaboration',
  })),
  {
    path: 'tests/e2e/relay-native-comparison.spec.ts',
    title: 'real ordinary Pact Session completes one exact Codex Luna task',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/real-stop.spec.ts',
    title:
      'real codex UI archive interrupts its foreground command before the delayed filesystem effect',
    tier: 'extended',
    scenario: 'stop',
  },
  {
    path: 'tests/e2e/real-stop.spec.ts',
    title:
      'real claude UI archive interrupts its foreground command before the delayed filesystem effect',
    tier: 'extended',
    scenario: 'stop',
  },
  {
    path: 'tests/e2e/anchored-comments.spec.ts',
    title: 'persists a Message Comment draft and restores its Composer chip after restart',
    tier: 'extended',
    scenario: 'comment-variants',
  },
  {
    path: 'tests/e2e/anchored-comments.spec.ts',
    title:
      'preserves an eleven-Comment draft bundle across restart without the retired ten-item limit',
    tier: 'extended',
    scenario: 'comment-variants',
  },
  {
    path: 'tests/e2e/appearance.spec.ts',
    title: 'previews and persists global Appearance settings across a real restart',
    tier: 'extended',
    scenario: 'appearance',
  },
  {
    path: 'tests/e2e/appearance.spec.ts',
    title: 'restores the last committed appearance when a save fails',
    tier: 'extended',
    scenario: 'appearance',
  },
  {
    path: 'tests/e2e/appearance.spec.ts',
    title: 'macOS page Alpha follows transparency strength while Solid stays opaque',
    tier: 'extended',
    platforms: ['darwin'],
    scenario: 'appearance',
  },
  {
    path: 'tests/e2e/collaboration-result-real.spec.ts',
    title: 'real codex submits a required plan in its first authorized root Turn @real',
    tier: 'extended',
    scenario: 'collaboration',
  },
  {
    path: 'tests/e2e/collaboration-result-real.spec.ts',
    title: 'real claude submits a required plan in its first authorized root Turn @real',
    tier: 'extended',
    scenario: 'collaboration',
  },
  {
    path: 'tests/e2e/conversation-history-performance.spec.ts',
    title: 'opens a 10,000-Message Session through bounded pages and keeps large bodies bounded',
    tier: 'extended',
    scenario: 'performance',
  },
  {
    path: 'tests/e2e/conversation-history-performance.spec.ts',
    title:
      'Comment navigation mounts the exact offscreen source and preserves its selection while scrolling',
    tier: 'extended',
    scenario: 'performance',
  },
  {
    path: 'tests/e2e/conversation-visibility.spec.ts',
    title: 'read Retry never resends and hidden detail cancellation permits another expansion',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/default-session-settings.spec.ts',
    title: 'saves first-use defaults and reopens the singleton from Settings',
    tier: 'extended',
    scenario: 'first-use',
  },
  {
    path: 'tests/e2e/project-catalog.spec.ts',
    title: 'adds, restores, collapses, archives, and re-adds a local Project',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/project-file-performance.spec.ts',
    title: 'keeps maximum-size plain files complete while mounting only viewport code rows',
    tier: 'extended',
    scenario: 'performance',
  },
  {
    path: 'tests/e2e/project-file-performance.spec.ts',
    title:
      'recreates JSON language service across TypeScript and releases Workers after repeated views',
    tier: 'extended',
    scenario: 'performance',
  },
  {
    path: 'tests/e2e/project-file-performance.spec.ts',
    title: 'applies the same Comment quote limit to LF-normalized CRLF files',
    tier: 'extended',
    scenario: 'performance',
  },
  {
    path: 'tests/e2e/real-context.spec.ts',
    title: 'real explicit Claude request after peer failure never reruns Codex',
    tier: 'extended',
    scenario: 'fault-and-capacity-variants',
  },
  {
    path: 'tests/e2e/real-context.spec.ts',
    title: 'real large text exceeds the old Composer ceiling and preserves original Comments',
    tier: 'extended',
    scenario: 'fault-and-capacity-variants',
  },
  {
    path: 'tests/e2e/real-context.spec.ts',
    title: 'real background model failure remains attached to its Session Run',
    tier: 'extended',
    scenario: 'fault-and-capacity-variants',
  },
  {
    path: 'tests/e2e/real-context.spec.ts',
    title: 'real Fork refuses a source without peer Native history',
    tier: 'extended',
    scenario: 'fault-and-capacity-variants',
  },
  {
    path: 'tests/e2e/real-environment.spec.ts',
    title: 'real CLIs report independent readiness and first-use gating',
    tier: 'extended',
    scenario: 'first-use',
  },
  {
    path: 'tests/e2e/real-environment.spec.ts',
    title: 'real configuration loss offers configuration recovery',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/real-environment.spec.ts',
    title: 'real configuration loss keeps existing work readable',
    tier: 'extended',
    scenario: 'recovery',
  },
  {
    path: 'tests/e2e/real-image-input.spec.ts',
    title: 'real @all Agents read the same code that exists only in attached image pixels',
    tier: 'extended',
    scenario: 'image-input',
  },
  {
    path: 'tests/e2e/real-initialization.spec.ts',
    title:
      'real unconfirmed Fork keeps the committed child locked and resumes the same candidate once after restart',
    tier: 'extended',
    scenario: 'candidate-recovery-variants',
  },
  {
    path: 'tests/e2e/real-initialization.spec.ts',
    title:
      'real unconfirmed rebuild checks its actual candidate before one confirmed replacement and never replays',
    tier: 'extended',
    scenario: 'candidate-recovery-variants',
  },
  {
    path: 'tests/e2e/real-input-return.spec.ts',
    title: 'real occupied writer returns frozen Codex input and Comments; new draft empty',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/real-input-return.spec.ts',
    title: 'real occupied writer returns frozen Codex input and Comments; new draft preserved',
    tier: 'extended',
    scenario: 'draft-integrity',
  },
  {
    path: 'tests/e2e/real-inspection-fault.spec.ts',
    title: 'real silent Retry reads actual evidence without authorizing generation',
    tier: 'extended',
    scenario: 'inspection-fault-variants',
  },
  {
    path: 'tests/e2e/real-lifecycle.spec.ts',
    title: 'real lost ACK recovers the actual completed result without resend; warm inspection',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/real-lifecycle.spec.ts',
    title: 'real lost ACK recovers the actual completed result without resend; cold inspection',
    tier: 'extended',
    scenario: 'recovery',
  },
  {
    path: 'tests/e2e/real-lifecycle.spec.ts',
    title: 'real absence and empty interruption never authorize replay or old-task rebuild',
    tier: 'extended',
    scenario: 'recovery',
  },
  {
    path: 'tests/e2e/real-lifecycle.spec.ts',
    title: 'real completion releases the Composer while Native title evidence is delayed',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/real-lifecycle.spec.ts',
    title:
      'real graceful quit preserves interrupted text through a new explicit request and cold restart',
    tier: 'extended',
    scenario: 'recovery',
  },
  {
    path: 'tests/e2e/real-native.spec.ts',
    title: 'real @all completes each Agent once and keeps ordered distinct response rows',
    tier: 'core',
    scenario: 'routing',
  },
  {
    path: 'tests/e2e/real-native.spec.ts',
    title: 'real Claude follow-ups do not rerun Codex and both peer answers reach its next task',
    tier: 'extended',
    scenario: 'continuation',
  },
  {
    path: 'tests/e2e/real-native.spec.ts',
    title:
      'real Native first title accepts an IPC rename and cold resume preserves title and identity',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/real-peer-assistance.spec.ts',
    title:
      'real claude structured peer request stays inert until Ask and executes the other Agent once',
    tier: 'extended',
    scenario: 'collaboration',
  },
  {
    path: 'tests/e2e/real-peer-assistance.spec.ts',
    title:
      'real codex structured peer request stays inert until Ask and executes the other Agent once',
    tier: 'extended',
    scenario: 'collaboration',
  },
  {
    path: 'tests/e2e/real-peer-assistance.spec.ts',
    title:
      'real Not now dismisses the proposal without a peer task and plain mention text cannot create one',
    tier: 'extended',
    scenario: 'collaboration',
  },
  {
    path: 'tests/e2e/real-performance.spec.ts',
    title: 'real five active Sessions reject a sixth without accepting input',
    tier: 'extended',
    scenario: 'performance',
  },
  {
    path: 'tests/e2e/real-performance.spec.ts',
    title: 'real sequential Sessions bound Adapter retention',
    tier: 'extended',
    scenario: 'performance',
  },
  {
    path: 'tests/e2e/real-performance.spec.ts',
    title: 'real inactive Session streaming retains completion, unread and Selection',
    tier: 'extended',
    scenario: 'performance',
  },
  {
    path: 'tests/e2e/real-permissions.spec.ts',
    title: 'real once permission executes its actual command and does not grant a new Session',
    tier: 'extended',
    scenario: 'permissions',
  },
  {
    path: 'tests/e2e/real-permissions.spec.ts',
    title: 'real session permission executes its actual command and does not grant a new Session',
    tier: 'extended',
    scenario: 'permissions',
  },
  {
    path: 'tests/e2e/real-recovery.spec.ts',
    title:
      'real Fork preserves both Native histories and the source draft through cold initialization without a Model task',
    tier: 'extended',
    scenario: 'recovery',
  },
  {
    path: 'tests/e2e/real-recovery.spec.ts',
    title:
      'real Retry inspection of a moved Native record keeps the draft read-only and rebuilds once without replay',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/real-routing.spec.ts',
    title:
      'real @all preserves distinct ordered rows while the second Agent waits for actual permission',
    tier: 'extended',
    scenario: 'routing',
  },
  {
    path: 'tests/e2e/real-settings.spec.ts',
    title:
      'real defaults and Session overrides preserve frozen native settings, next-task routing and cold copies',
    tier: 'extended',
    scenario: 'settings',
  },
  {
    path: 'tests/e2e/real-source-read.spec.ts',
    title: 'real source-read refusal remains distinct and accepts no input',
    tier: 'extended',
    scenario: 'source-integrity',
  },
  {
    path: 'tests/e2e/real-startup.spec.ts',
    title: 'real Session startup closes its native catalog processes without a Model Turn',
    tier: 'extended',
    scenario: 'first-use',
  },
  {
    path: 'tests/e2e/real-stop.spec.ts',
    title:
      'real codex UI Stop preserves received text and unsent input before one explicit continuation; @all never starts its secondary',
    tier: 'extended',
    scenario: 'stop',
  },
  {
    path: 'tests/e2e/real-stop.spec.ts',
    title:
      'real claude UI Stop preserves received text and unsent input before one explicit continuation',
    tier: 'extended',
    scenario: 'stop',
  },
  {
    path: 'tests/e2e/real-stop.spec.ts',
    title:
      'real codex UI Stop retires an unanswered native permission without executing its command',
    tier: 'extended',
    scenario: 'stop',
  },
  {
    path: 'tests/e2e/real-stop.spec.ts',
    title:
      'real codex UI Stop interrupts its foreground command before the delayed filesystem effect',
    tier: 'extended',
    scenario: 'stop',
  },
  {
    path: 'tests/e2e/real-stop.spec.ts',
    title:
      'real claude UI Stop retires an unanswered native permission without executing its command',
    tier: 'extended',
    scenario: 'stop',
  },
  {
    path: 'tests/e2e/real-stop.spec.ts',
    title:
      'real claude UI Stop interrupts its foreground command before the delayed filesystem effect',
    tier: 'extended',
    scenario: 'stop',
  },
  {
    path: 'tests/e2e/real-workspace-changes.spec.ts',
    title:
      'real Claude edits preserve native versions and whole-card Undo rejects conflicts without partial writes',
    tier: 'extended',
    scenario: 'changes',
  },
  {
    path: 'tests/e2e/real-workspace-changes.spec.ts',
    title: 'real Codex edits record Git checkpoints with Before/After previews and reversible Undo',
    tier: 'extended',
    scenario: 'changes',
  },
  {
    path: 'tests/e2e/session-catalog-performance.spec.ts',
    title: 'loads five Sessions at a time and preserves activity and unread state after restart',
    tier: 'extended',
    scenario: 'performance',
  },
  {
    path: 'tests/e2e/session-catalog-performance.spec.ts',
    title: 'bounds Project DOM and preserves keyboard focus after scrolling a large Catalog',
    tier: 'extended',
    scenario: 'performance',
  },
  {
    path: 'tests/e2e/session-workspace.spec.ts',
    title: 'keeps Project context while creating, reopening, archiving, and restoring a Session',
    tier: 'extended',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/agy-real-provider.spec.ts',
    title:
      'opt-in local real Antigravity CLI smoke completes readiness, @agy prompt, cold SQLite verification, and Fork in isolated HOME',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/agy-real-provider.spec.ts',
    title:
      'opt-in local real Antigravity CLI completes 2-turn plan_review on same binding with gemini-pro-orchestrator and ask permissionMode',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY',
    scenario: 'additional-regression',
  },
  {
    path: 'tests/e2e/agy-collaboration-real.spec.ts',
    title:
      'opt-in real Primary agy authors multi-round Brain Plans v1 and v2 while Secondary codex reviews plans, implements after cold restart, and agy reviews code',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY_COLLAB',
    scenario: 'collaboration',
  },
  {
    path: 'tests/e2e/agy-collaboration-real.spec.ts',
    title:
      'opt-in real Primary codex plans and reviews code while Secondary agy reviews plan, implements under ask permissions, and cold session/load replay produces zero ghost edits',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY_COLLAB',
    scenario: 'collaboration',
  },
]

export const AGY_COLLAB_OPT_IN = 'PACT_E2E_REAL_AGY_COLLAB'
export const realPolicyHash = createHash('sha256').update(JSON.stringify(realCases)).digest('hex')
const caseKey = (path, title) => JSON.stringify([path, title])
const registered = new Map(realCases.map((item) => [caseKey(item.path, item.title), item]))
const isOptInEnabled = (item, env = process.env) => !item.optIn || env?.[item.optIn] === '1'

export function agyCollaborationRealCases(cases = realCases) {
  return cases.filter((item) => item.optIn === AGY_COLLAB_OPT_IN)
}

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

export function agyCollaborationGrep(cases = realCases) {
  const selected = agyCollaborationRealCases(cases)
  if (!selected.length) {
    throw new Error('No real Antigravity collaboration E2E cases are registered')
  }
  const branches = selected.map((item) => {
    const fileLabel = escapeRegex(item.path.replace(/^tests\/e2e\//u, ''))
    const titleLabel = escapeRegex(item.title)
    return `${fileLabel} ${titleLabel}`
  })
  return `(?:^| )(?:${branches.join('|')})(?: @\\S+)*$`
}

export function requireRealScope(scope) {
  if (!['core', 'full'].includes(scope)) throw new Error('Real E2E scope must be core or full')
  return scope
}

export function realCaseRequired(target, scope, platform = process.platform, env = process.env) {
  requireRealScope(scope)
  if (target.project !== 'real') return true
  const item = registered.get(caseKey(target.path, target.title))
  if (!item) throw new Error('Real E2E case has no reviewed core/extended classification')
  return (
    (!item.platforms || item.platforms.includes(platform)) &&
    isOptInEnabled(item, env) &&
    (scope === 'full' || item.tier === 'core')
  )
}

export function coreRealGrep() {
  return '@real-core\\b'
}

export function validateRealTags(listed) {
  for (const [key, test] of listed) {
    const item = registered.get(key)
    if (!item) throw new Error('Real E2E case has no reviewed core/extended classification')
    const tags = new Set((test.tags ?? []).map((tag) => (tag.startsWith('@') ? tag : `@${tag}`)))
    if (
      !tags.has(`@real-${item.tier}`) ||
      tags.has(`@real-${item.tier === 'core' ? 'extended' : 'core'}`)
    )
      throw new Error('Real E2E tag disagrees with the reviewed business classification')
  }
}

export function realReportCases(report, workspace) {
  const items = new Map()
  let count = 0
  function visit(suite, depth = 0) {
    if (depth > 32) throw new Error('Real E2E report nesting exceeds its bound')
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        if (++count > 256) throw new Error('Real E2E report exceeds 256 cases')
        if (test.projectName !== 'real') continue
        const file = isAbsolute(spec.file) ? relative(workspace, spec.file) : spec.file
        const normalized = file.replaceAll('\\', '/')
        const path = normalized.startsWith('tests/e2e/') ? normalized : `tests/e2e/${normalized}`
        const key = caseKey(path, spec.title)
        if (items.has(key)) throw new Error('Duplicate real E2E result identity')
        items.set(key, { ...test, tags: spec.tags })
      }
    }
    for (const child of suite.suites ?? []) visit(child, depth + 1)
  }
  for (const suite of report.suites ?? []) visit(suite)
  return items
}

function interpretObservedRealTest(test) {
  const results = test.results ?? []
  if (
    results.length === 1 &&
    ['passed', 'failed', 'timedOut', 'interrupted', 'skipped'].includes(results[0].status)
  ) {
    let status = results[0].status
    const duration = results[0].duration
    const durationValid = Number.isFinite(duration) && duration >= 0 && duration <= 2 * 60 * 60_000
    if (status === 'passed' && (test.expectedStatus !== 'passed' || test.status !== 'expected')) {
      status = 'failed'
    }
    return {
      status,
      durationMs: durationValid ? duration : 0,
      invalidDuration: !durationValid,
      invalidEvidence: false,
      failureCategory: {
        passed: 'none',
        failed: 'case-failed',
        timedOut: 'case-timeout',
        interrupted: 'execution-interrupted',
        skipped: 'case-skipped',
      }[status],
      reason:
        status === 'passed'
          ? 'All original case assertions passed.'
          : status === 'skipped'
            ? 'Skipped execution does not satisfy a required case.'
            : 'Execution failed or was interrupted; private diagnostics are withheld.',
    }
  }
  return {
    status: 'not-run',
    durationMs: 0,
    invalidDuration: false,
    invalidEvidence: true,
    failureCategory: 'invalid-evidence',
    reason:
      'No execution result; missing prerequisites, cancellation or early failure cannot pass.',
  }
}

/** Static case names and fixed reasons only: never export errors, attachments, output or config. */
export function evaluateRealReport(
  report,
  {
    suite = 'core',
    gate = suite,
    workspace = resolve(import.meta.dirname, '..'),
    identity = null,
    execution = 'completed',
    platform = process.platform,
    env = process.env,
  } = {},
) {
  requireRealScope(suite)
  requireRealScope(gate)
  if (suite === 'core' && gate === 'full') throw new Error('Full gate cannot use a core-only suite')
  if (!['completed', 'unavailable'].includes(execution))
    throw new Error('Invalid real execution state')
  const issues = []
  let observed = new Map()
  try {
    if (!report || !Array.isArray(report.suites)) throw new Error('Missing execution evidence')
    observed = realReportCases(report, workspace)
    if (report.errors?.length) issues.push('playwright-global-error')
  } catch {
    issues.push('missing-or-invalid-execution-evidence')
  }
  const publicIdentity = publicReportIdentity(identity)
  if (execution !== 'completed') issues.push('runner-or-preparation-failed')
  if ([...observed.keys()].some((key) => !registered.has(key)))
    issues.push('unclassified-real-case')
  if (suite === 'core' && [...observed.keys()].some((key) => registered.get(key)?.tier !== 'core'))
    issues.push('unexpected-case-outside-selected-suite')
  const cases = realCases.map((item) => {
    const test = observed.get(caseKey(item.path, item.title))
    const applicable = !item.platforms || item.platforms.includes(platform)
    const optedIn = isOptInEnabled(item, env)
    let status = 'not-run',
      durationMs = 0,
      failureCategory = item.tier === 'extended' && suite === 'core' ? 'deferred' : 'missing-result'
    let reason =
      item.tier === 'extended' && suite === 'core'
        ? 'Deferred to explicitly requested manual full regression.'
        : 'No execution result; missing prerequisites, cancellation or early failure cannot pass.'
    if (test) {
      const interpreted = interpretObservedRealTest(test)
      if (interpreted.invalidDuration) issues.push('invalid-case-duration')
      if (interpreted.invalidEvidence) {
        issues.push('missing-result-or-retries')
        failureCategory = interpreted.failureCategory
      } else {
        status = interpreted.status
        durationMs = interpreted.durationMs
        failureCategory = interpreted.failureCategory
        reason = interpreted.reason
      }
    }
    const skippedByOptIn =
      Boolean(test) &&
      Array.isArray(test.results) &&
      test.results.length === 1 &&
      test.results[0].status === 'skipped'
    const activeOptIn = optedIn || (Boolean(test) && !skippedByOptIn)
    if (!applicable && ['not-run', 'skipped'].includes(status)) {
      status = 'not-applicable'
      failureCategory = 'other-platform'
      reason = 'This native case is required on its declared target platform, not this runner.'
    } else if (!activeOptIn && ['not-run', 'skipped'].includes(status)) {
      status = 'not-run'
      durationMs = 0
      failureCategory = 'deferred'
      reason = 'Deferred to explicitly opted-in provider regression.'
    }
    return Object.assign({}, item, {
      applicable,
      required: applicable && activeOptIn && (gate === 'full' || item.tier === 'core'),
      status,
      durationMs,
      failureCategory,
      reason,
    })
  })
  const count = (tier, status) =>
    cases.filter((item) => item.tier === tier && item.status === status).length
  const tiers = Object.fromEntries(
    ['core', 'extended'].map((tier) => [
      tier,
      {
        total: cases.filter((item) => item.tier === tier).length,
        passed: count(tier, 'passed'),
        failed: cases.filter(
          (item) =>
            item.tier === tier && ['failed', 'timedOut', 'interrupted'].includes(item.status),
        ).length,
        skipped: count(tier, 'skipped'),
        notApplicable: count(tier, 'not-applicable'),
        notRun: count(tier, 'not-run'),
      },
    ]),
  )
  return {
    schemaVersion: 1,
    policyHash: realPolicyHash,
    suite,
    gate,
    identity: publicIdentity,
    platform,
    architecture: process.arch,
    issues: [...new Set(issues)],
    tiers,
    cases,
    gatePassed:
      issues.length === 0 &&
      cases.filter((item) => item.required).every((item) => item.status === 'passed'),
    fullSuitePassed:
      issues.length === 0 && cases.every((item) => !item.applicable || item.status === 'passed'),
  }
}

export function realReportMarkdown(report) {
  const lines = [
    '# Real Provider E2E',
    '',
    `Selected suite: **${report.suite}**; required gate: **${report.gate}**; gate: **${report.gatePassed ? 'PASS' : 'FAIL'}**; full suite: **${report.fullSuitePassed ? 'PASS' : 'NOT PASSED'}**.`,
    `Platform: ${report.platform}/${report.architecture}; policy: \`${report.policyHash}\`.`,
  ]
  lines.push(reportIdentityMarkdown(report.identity))
  lines.push(
    '',
    '| Tier | Passed | Failed/interrupted | Skipped | Not run | Other platform | Total |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: |',
  )
  for (const [tier, counts] of Object.entries(report.tiers))
    lines.push(
      `| ${tier} | ${counts.passed} | ${counts.failed} | ${counts.skipped} | ${counts.notRun} | ${counts.notApplicable} | ${counts.total} |`,
    )
  if (report.issues.length) lines.push('', `Evidence problems: ${report.issues.join(', ')}.`)
  if (report.reportFiles) {
    lines.push(
      '',
      `Report files: \`${report.reportFiles.json}\`, \`${report.reportFiles.markdown}\`.`,
    )
    if (report.reportFiles.artifactName)
      lines.push(`Actions artifact: **${report.reportFiles.artifactName}**, retained for 14 days.`)
    if (report.reportFiles.localDirectory)
      lines.push(`Persistent local report: \`${report.reportFiles.localDirectory}\`.`)
  }
  lines.push(
    '',
    '| Tier / scenario | Case | Required | Result | Duration (s) | Failure category | Reason |',
    '| --- | --- | --- | --- | ---: | --- | --- |',
  )
  for (const item of report.cases)
    lines.push(
      `| ${item.tier} / ${item.scenario} | ${item.title.replaceAll('|', '\\|')} | ${item.required ? 'yes' : 'no'} | ${item.status} | ${(item.durationMs / 1000).toFixed(2)} | ${item.failureCategory} | ${item.reason} |`,
    )
  return `${lines.join('\n')}\n`
}

export async function writeRealReport(report, directory, summary, options = {}) {
  return writeE2EReport(report, {
    ...options,
    directory,
    summary,
    basename: 'real-summary',
    markdown: realReportMarkdown,
  })
}

export function evaluateAgyCollaborationReport(
  report,
  {
    cases = realCases,
    workspace = resolve(import.meta.dirname, '..'),
    identity = null,
    execution = 'completed',
    platform = process.platform,
    env = process.env,
  } = {},
) {
  if (!['completed', 'unavailable'].includes(execution))
    throw new Error('Invalid real execution state')
  const issues = []
  const optedIn = env?.[AGY_COLLAB_OPT_IN] === '1'
  if (!optedIn) issues.push('opt-in-disabled')
  const selected = agyCollaborationRealCases(cases)
  if (!selected.length) issues.push('no-registered-cases')
  const selectedKeys = new Set(selected.map((item) => caseKey(item.path, item.title)))
  let observed = new Map()
  try {
    if (!report || !Array.isArray(report.suites)) throw new Error('Missing execution evidence')
    observed = realReportCases(report, workspace)
    if (report.errors?.length) issues.push('playwright-global-error')
  } catch {
    issues.push('missing-or-invalid-execution-evidence')
  }
  const publicIdentity = publicReportIdentity(identity)
  if (execution !== 'completed') issues.push('runner-or-preparation-failed')
  if ([...observed.keys()].some((key) => !selectedKeys.has(key)))
    issues.push('unexpected-case-executed')

  let applicableCount = 0
  let applicablePassed = 0
  const evaluatedCases = selected.map((item) => {
    const test = observed.get(caseKey(item.path, item.title))
    const applicable = !item.platforms || item.platforms.includes(platform)
    let status = 'not-run',
      durationMs = 0,
      failureCategory = applicable ? 'missing-result' : 'other-platform',
      reason = applicable
        ? 'No execution result; missing prerequisites, cancellation or early failure cannot pass.'
        : 'This native case is required on its declared target platform, not this runner.'
    if (test) {
      const interpreted = interpretObservedRealTest(test)
      if (interpreted.invalidDuration) issues.push('invalid-case-duration')
      if (interpreted.invalidEvidence) {
        issues.push('missing-result-or-retries')
        failureCategory = interpreted.failureCategory
      } else {
        status = interpreted.status
        durationMs = interpreted.durationMs
        failureCategory = interpreted.failureCategory
        reason = interpreted.reason
      }
    } else if (!applicable) {
      status = 'not-applicable'
    }
    if (applicable) {
      applicableCount += 1
      if (status === 'passed') applicablePassed += 1
      else issues.push('required-case-not-passed')
    }
    return Object.assign({}, item, {
      applicable,
      required: applicable,
      status,
      durationMs,
      failureCategory,
      reason,
    })
  })
  if (applicableCount === 0) issues.push('no-applicable-cases-on-platform')
  if (applicableCount > 0 && applicablePassed !== applicableCount)
    issues.push('required-case-not-passed')

  return {
    schemaVersion: 1,
    policyHash: realPolicyHash,
    suite: 'agy-collaboration',
    identity: publicIdentity,
    platform,
    architecture: process.arch,
    issues: [...new Set(issues)],
    cases: evaluatedCases,
    gatePassed: issues.length === 0,
  }
}

export function agyCollaborationReportMarkdown(report) {
  const lines = [
    '# Real Antigravity Collaboration E2E',
    '',
    `Suite: **${report.suite}**; gate: **${report.gatePassed ? 'PASS' : 'FAIL'}**.`,
    `Platform: ${report.platform}/${report.architecture}; policy: \`${report.policyHash}\`.`,
    reportIdentityMarkdown(report.identity),
  ]
  if (report.issues.length) lines.push('', `Evidence problems: ${report.issues.join(', ')}.`)
  if (report.reportFiles) {
    lines.push(
      '',
      `Report files: \`${report.reportFiles.json}\`, \`${report.reportFiles.markdown}\`.`,
      `Persistent local report: \`${report.reportFiles.localDirectory}\`.`,
    )
  }
  lines.push(
    '',
    '| Tier / scenario | Case | Required | Result | Duration (s) | Failure category | Reason |',
    '| --- | --- | --- | --- | ---: | --- | --- |',
  )
  for (const item of report.cases)
    lines.push(
      `| ${item.tier} / ${item.scenario} | ${item.title.replaceAll('|', '\\|')} | ${item.required ? 'yes' : 'no'} | ${item.status} | ${(item.durationMs / 1000).toFixed(2)} | ${item.failureCategory} | ${item.reason} |`,
    )
  return `${lines.join('\n')}\n`
}

export async function writeAgyCollaborationReport(report, directory, summary, options = {}) {
  return writeE2EReport(report, {
    ...options,
    directory,
    summary,
    basename: 'real-summary',
    markdown: agyCollaborationReportMarkdown,
  })
}

if (isScriptEntry(import.meta.url)) {
  // Report completion runs even when the private executor failed before emitting JSON.
  // An absent report is a visible failure, never fabricated passing evidence.
  void (async () => {
    const [suite, gate, directory, identityPath] = process.argv.slice(2)
    if (!directory || !isAbsolute(directory))
      throw new Error('Explicit real evidence directory is required')
    let raw = null
    try {
      raw = await readE2EJson(join(directory, 'real.json'))
    } catch {
      // Admission/run failure is represented below without copying any unsafe exception.
    }
    let identity = null,
      identityUnavailable = !identityPath
    if (identityPath) {
      try {
        identity = await readCiReportIdentity(identityPath)
      } catch {
        identityUnavailable = true
      }
    }
    const report = evaluateRealReport(raw, {
      suite,
      gate,
      identity,
      workspace: process.env.PACT_CI_WORKSPACE,
      execution: process.env.PACT_REAL_EXECUTION_COMPLETED === 'true' ? 'completed' : 'unavailable',
    })
    if (identityUnavailable) {
      report.issues.push('missing-or-invalid-ci-code-identity')
      report.gatePassed = false
      report.fullSuitePassed = false
    }
    const written = await writeRealReport(report, directory, process.env.GITHUB_STEP_SUMMARY, {
      workspace: process.env.PACT_CI_WORKSPACE ?? resolve(import.meta.dirname, '..'),
      artifactName: process.env.PACT_REAL_REPORT_ARTIFACT,
    })
    console.log(
      `Safe real E2E report: ${written.report.reportFiles.localDirectory}/real-summary.md`,
    )
    if (!report.gatePassed) process.exitCode = 1
  })().catch(() => {
    console.error('Real E2E report could not be completed; gate remains failed.')
    process.exitCode = 1
  })
}
