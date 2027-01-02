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

// Exact physical-truth real CLI business cases, independent of mutable tags or outcomes.
export const realCases = [
  {
    path: 'tests/e2e/real/01-claude-live-session-and-edits.spec.ts',
    title:
      'real Claude persistent session edits files, rejects Undo conflicts, and resumes cold via --resume',
    tier: 'core',
    scenario: 'claude-live-edits',
  },
  {
    path: 'tests/e2e/real/02-codex-app-server-and-checkpoint.spec.ts',
    title:
      'real Codex app-server edits via apply_patch, records Git checkpoints with Undo, and resumes cold via thread/resume',
    tier: 'core',
    scenario: 'codex-live-checkpoints',
  },
  {
    path: 'tests/e2e/real/03-permissions-and-physical-stop.spec.ts',
    title:
      'real ask permission executes its approved command once and does not grant a new Session',
    tier: 'core',
    scenario: 'permissions',
  },
  {
    path: 'tests/e2e/real/03-permissions-and-physical-stop.spec.ts',
    title:
      'real UI Stop physically terminates a delayed foreground shell command before its file write lands on disk',
    tier: 'core',
    scenario: 'physical-stop',
  },
  {
    path: 'tests/e2e/real/04-role-delegation.spec.ts',
    title:
      'real Claude Lead delegates read-only @advisor and writable @worker via delegate_role with Proposal Bar approval',
    tier: 'extended',
    scenario: 'role-delegation',
  },
  {
    path: 'tests/e2e/real/04-role-delegation.spec.ts',
    title:
      'real Codex Lead delegates read-only @advisor and writable @worker via delegate_role with Proposal Bar approval',
    tier: 'extended',
    scenario: 'role-delegation',
  },
  {
    path: 'tests/e2e/real/05-multimodal-image-input.spec.ts',
    title:
      'real Codex and Claude read the exact six-digit code that exists only in attached image pixels',
    tier: 'extended',
    scenario: 'image-input',
  },
  {
    path: 'tests/e2e/real/06-cli-probe-and-auth-loss.spec.ts',
    title: 'real CLIs report independent readiness and first-use gating',
    tier: 'extended',
    scenario: 'first-use',
  },
  {
    path: 'tests/e2e/real/06-cli-probe-and-auth-loss.spec.ts',
    title: 'real configuration loss offers recovery and keeps existing work readable',
    tier: 'extended',
    scenario: 'recovery',
  },
  {
    path: 'tests/e2e/real/07-mid-session-switch-and-handoff.spec.ts',
    title:
      'real mid-session Lead model change, CLI default reset, and Lead CLI switch carry context across Claude and Codex',
    tier: 'extended',
    scenario: 'mid-session-switch',
  },
  {
    path: 'tests/e2e/real/07-mid-session-switch-and-handoff.spec.ts',
    title:
      'real post-Q&A dirty-Main promotion to worktree carries uncommitted edits and conversation context across workspace generations',
    tier: 'extended',
    scenario: 'mid-session-switch',
  },
  {
    path: 'tests/e2e/real/08-universal-skills.spec.ts',
    title:
      'real CLI progressive disclosure reads approved project SKILL.md via read_pact_skill and records Loaded skill without touching native CLI homes',
    tier: 'extended',
    scenario: 'universal-skills',
  },
  {
    path: 'tests/e2e/real/09-checkpoint-range-and-worktree-fork.spec.ts',
    title:
      'real Claude multi-step edits support checkpoint range diff, session line origins, and dual-state worktree fork across Claude dual-store CWD',
    tier: 'extended',
    scenario: 'claude-live-edits',
  },
  {
    path: 'tests/e2e/real/10-side-chat-live-collab.spec.ts',
    title:
      'real Claude side chat inherits Ask mode with zero permission popups on cwd read + read_parent_session + send_parent_message and delivers @Main takeaway',
    tier: 'core',
    scenario: 'side-chat',
  },
  {
    path: 'tests/e2e/real/10-side-chat-live-collab.spec.ts',
    title:
      'real Codex side chat inherits Ask mode with zero permission popups on cwd read + read_parent_session + send_parent_message and delivers @Main takeaway',
    tier: 'extended',
    scenario: 'side-chat',
  },
  {
    path: 'tests/e2e/real/11-permission-modes-matrix.spec.ts',
    title:
      'real Claude and Codex Full access executes file write and shell command with zero approval prompts after UI confirmation',
    tier: 'extended',
    scenario: 'permissions',
  },
  {
    path: 'tests/e2e/real/11-permission-modes-matrix.spec.ts',
    title:
      'real Claude and Codex Auto mode completes benign workspace write under native auto classification with zero approval prompts',
    tier: 'extended',
    scenario: 'permissions',
  },
  {
    path: 'tests/e2e/real/11-permission-modes-matrix.spec.ts',
    title:
      'real Codex Native settings avoids config.toml project trust pollution and Read-only Lead under Full access reads cwd and read_pact_skill without direct file-edit tools while /plan stays frozen',
    tier: 'extended',
    scenario: 'permissions',
  },
  {
    path: 'tests/e2e/real/11-permission-modes-matrix.spec.ts',
    title:
      'opt-in real AGY Full access, Read-only Lead, and Side Chat live permission inheritance complete with zero approval prompts and deliver @Main takeaway',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY_COLLAB',
    scenario: 'permissions',
  },
  {
    path: 'tests/e2e/real/11-permission-modes-matrix.spec.ts',
    title:
      'opt-in real AGY Read-only role in Auto mode auto-allows verified git/grep inspection, prompts on unverified command, shows UI notice, and preserves read-only protection',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY_COLLAB',
    scenario: 'permissions',
  },
  {
    path: 'tests/e2e/real/agy-collaboration.spec.ts',
    title:
      'opt-in real Primary agy authors multi-round Brain Plans v1 and v2 while Secondary codex reviews plans, implements after cold restart, and agy reviews code',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY_COLLAB',
    scenario: 'collaboration',
  },
  {
    path: 'tests/e2e/real/agy-collaboration.spec.ts',
    title:
      'opt-in real Primary codex plans and reviews code while Secondary agy reviews plan, implements under ask permissions, and cold session/load replay produces zero ghost edits',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY_COLLAB',
    scenario: 'collaboration',
  },
  {
    path: 'tests/e2e/real/agy-collaboration.spec.ts',
    title:
      'opt-in real Primary agy Lead delegates read-only @advisor and writable @worker via delegate_role to Secondary codex',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY_COLLAB',
    scenario: 'collaboration',
  },
  {
    path: 'tests/e2e/real/agy-collaboration.spec.ts',
    title:
      'opt-in real Lead agy completes prompt, cold SQLite trajectory verification, and Fork in isolated HOME',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY_COLLAB',
    scenario: 'recovery',
  },
  {
    path: 'tests/e2e/real/agy-collaboration.spec.ts',
    title:
      'opt-in real tri-agent collaboration coordinates Read-only agy Lead, claude @advisor, and codex @coder from /plan to code review',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY_COLLAB',
    scenario: 'collaboration',
  },
  {
    path: 'tests/e2e/real/agy-collaboration.spec.ts',
    title:
      'opt-in real concurrent agy sessions reuse one isolated identity worker across cold and live-WAL pre-prompt inspections without timeout',
    tier: 'extended',
    optIn: 'PACT_E2E_REAL_AGY_COLLAB',
    scenario: 'recovery',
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
