import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  AGY_COLLAB_OPT_IN,
  agyCollaborationGrep,
  agyCollaborationRealCases,
  realCases,
  coreRealGrep,
  evaluateAgyCollaborationReport,
  evaluateRealReport,
  realReportMarkdown,
  realCaseRequired,
  realReportCases,
  writeRealReport,
  validateRealTags,
} from './real-e2e-policy.mjs'

const workspace = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const playwrightCli = require.resolve('@playwright/test/cli')
const compare = (left, right) => left.localeCompare(right)
const key = (item) => JSON.stringify([item.path, item.title])
function fixture(suite = 'full') {
  return {
    suites: [
      {
        specs: realCases
          .filter((item) => suite === 'full' || item.tier === 'core')
          .map((item) => ({
            file: item.path,
            title: item.title,
            tests: [
              {
                projectName: 'real',
                expectedStatus: 'passed',
                status: 'expected',
                results: [{ status: 'passed', duration: 1 }],
              },
            ],
          })),
      },
    ],
    errors: [],
  }
}
const first = (report, tier, platform = process.platform) =>
  report.suites[0].specs.find((spec) => {
    const item = realCases.find((entry) => key(entry) === JSON.stringify([spec.file, spec.title]))
    return item?.tier === tier && (!item.platforms || item.platforms.includes(platform))
  }).tests[0]
const fail = (result, status = 'failed') => {
  result.status = 'unexpected'
  result.results[0].status = status
}

await test('actual Playwright discovery is completely classified and core selection selects exactly the reviewed cases', () => {
  const discover = (args) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        [playwrightCli, 'test', '--project=real', '--list', '--reporter=json', ...args],
        { cwd: workspace, encoding: 'utf8', timeout: 30000, maxBuffer: 8 * 1024 * 1024 },
      ),
    )
  const listed = realReportCases(discover([]), workspace)
  validateRealTags(listed)
  assert.deepEqual([...listed.keys()].toSorted(compare), realCases.map(key).toSorted(compare))
  const core = realReportCases(discover(['--grep', coreRealGrep()]), workspace)
  assert.deepEqual(
    [...core.keys()].toSorted(compare),
    realCases
      .filter((item) => item.tier === 'core')
      .map(key)
      .toSorted(compare),
  )
  assert.equal(core.size, 5)
  assert.equal(listed.size - core.size, 19)
  assert.deepEqual(
    realCases.filter((item) => item.tier === 'core').map((item) => item.title),
    [
      'real Claude persistent session edits files, rejects Undo conflicts, and resumes cold via --resume',
      'real Codex app-server edits via apply_patch, records Git checkpoints with Undo, and resumes cold via thread/resume',
      'real ask permission executes its approved command once and does not grant a new Session',
      'real UI Stop physically terminates a delayed foreground shell command before its file write lands on disk',
      'real Claude side chat inherits Ask mode with zero permission popups on cwd read + read_parent_session + send_parent_message and delivers @Main takeaway',
    ],
  )
})

await test('core success reports every deferred case without claiming a complete regression', () => {
  const report = evaluateRealReport(fixture('core'))
  assert.equal(report.gatePassed, true)
  assert.equal(report.fullSuitePassed, false)
  assert.deepEqual(report.tiers.core, {
    total: 5,
    passed: 5,
    failed: 0,
    skipped: 0,
    notRun: 0,
    notApplicable: 0,
  })
  assert.equal(report.tiers.extended.notRun + report.tiers.extended.notApplicable, 19)
  assert(
    report.cases
      .filter((item) => item.tier === 'extended')
      .every(
        (item) =>
          (item.reason.includes('Deferred') || item.status === 'not-applicable') && !item.required,
      ),
  )
})

await test('extended failure remains reported while core passes; explicitly selected full gate fails', () => {
  for (const platform of ['darwin', 'win32']) {
    const raw = fixture()
    fail(first(raw, 'extended', platform))
    const pr = evaluateRealReport(raw, { suite: 'full', gate: 'core', platform })
    assert.equal(pr.gatePassed, true)
    assert.equal(pr.fullSuitePassed, false)
    assert.equal(pr.tiers.extended.failed, 1)
    assert.equal(
      evaluateRealReport(raw, { suite: 'full', gate: 'full', platform }).gatePassed,
      false,
    )
    assert.equal(evaluateRealReport(fixture(), { suite: 'full', platform }).fullSuitePassed, true)
  }
})

for (const status of ['failed', 'timedOut', 'interrupted', 'skipped'])
  // oxlint-disable-next-line eslint/no-await-in-loop -- Independent gate proofs retain distinct case outcomes.
  await test(`a core ${status} result cannot pass`, () => {
    const raw = fixture('core')
    fail(first(raw, 'core'), status)
    assert.equal(evaluateRealReport(raw).gatePassed, false)
  })

await test('missing case, missing report, global error, preparation failure and retried success fail closed', () => {
  const raw = fixture('core')
  raw.suites[0].specs.pop()
  assert.equal(evaluateRealReport(raw).gatePassed, false)
  assert.equal(evaluateRealReport(null).gatePassed, false)
  assert.equal(evaluateRealReport({ ...fixture('core'), errors: [{}] }).gatePassed, false)
  assert.equal(evaluateRealReport(fixture('core'), { execution: 'unavailable' }).gatePassed, false)
  const retried = fixture('core')
  first(retried, 'core').results.push({ status: 'passed', duration: 1 })
  assert.equal(evaluateRealReport(retried).gatePassed, false)
})

await test('unknown, duplicate, unexpected-tier and malformed-duration evidence cannot pass', () => {
  const unknown = fixture('core')
  unknown.suites[0].specs[0].title = 'unreviewed test'
  assert.equal(evaluateRealReport(unknown).gatePassed, false)
  const duplicate = fixture('core')
  duplicate.suites[0].specs.push(duplicate.suites[0].specs[0])
  assert.equal(evaluateRealReport(duplicate).gatePassed, false)
  assert.equal(evaluateRealReport(fixture(), { suite: 'core' }).gatePassed, false)
  const invalid = fixture('core')
  first(invalid, 'core').results[0].duration = Infinity
  assert.equal(evaluateRealReport(invalid).gatePassed, false)
  assert.throws(
    () => evaluateRealReport(fixture('core'), { suite: 'core', gate: 'full' }),
    /Full gate/,
  )
  assert.throws(
    () => realCaseRequired({ path: 'new.spec.ts', title: 'new', project: 'real' }, 'core'),
    /no reviewed/,
  )
})

await test('published JSON and Markdown exclude raw model output, errors, traces, attachments and config', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pact-real-policy-report-'))
  try {
    const raw = fixture('core')
    const secret = 'synthetic-nonfunctional-private-report-canary'
    raw.config = { metadata: { secret } }
    first(raw, 'core').results[0].error = { message: secret, stack: secret }
    first(raw, 'core').results[0].stdout = [{ text: secret }]
    first(raw, 'core').results[0].attachments = [{ path: secret, body: secret }]
    const report = evaluateRealReport(raw)
    await writeRealReport(report, directory)
    const text =
      (await readFile(join(directory, 'real-summary.json'), 'utf8')) +
      (await readFile(join(directory, 'real-summary.md'), 'utf8'))
    assert.equal(text.includes(secret), false)
    assert(realReportMarkdown(report).includes('not-run'))
    await assert.rejects(writeRealReport(report, directory), /EEXIST/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

await test('missing, dual and incorrectly reassigned Playwright tier tags cannot reduce the gate', () => {
  const core = realCases.find((item) => item.tier === 'core')
  for (const tags of [[], ['real-extended'], ['real-core', 'real-extended']])
    assert.throws(() => validateRealTags(new Map([[key(core), { tags }]])), /disagrees/)
})

await test('all default real core and extended cases are required on both macOS and Windows while opt-in AGY cases require opt-in', () => {
  for (const platform of ['darwin', 'win32']) {
    const coreRequired = realCases.filter((item) =>
      realCaseRequired({ ...item, project: 'real' }, 'core', platform, {}),
    )
    assert.equal(coreRequired.length, 5)
    const fullRequiredDefault = realCases.filter((item) =>
      realCaseRequired({ ...item, project: 'real' }, 'full', platform, {}),
    )
    assert.equal(fullRequiredDefault.length, 18)
    const fullRequiredWithAgy = realCases.filter((item) =>
      realCaseRequired({ ...item, project: 'real' }, 'full', platform, {
        [AGY_COLLAB_OPT_IN]: '1',
      }),
    )
    assert.equal(fullRequiredWithAgy.length, 24)
  }
})

const reportIdentity = {
  schemaVersion: 1,
  kind: 'ci',
  repository: 'mbaxszy7/Pact',
  sourceSha: 'a'.repeat(40),
  runId: 1234,
  runAttempt: 2,
  eventName: 'pull_request',
  ref: 'refs/pull/12/merge',
}

await test('canonical run metadata excludes arbitrary private extensions from both report formats', () => {
  const secret = 'synthetic-nonfunctional-private-identity-canary'
  const report = evaluateRealReport(fixture('core'), {
    identity: { ...reportIdentity, privateConfig: { token: secret }, secret },
  })
  assert.equal(report.gatePassed, true)
  assert.equal(JSON.stringify(report).includes(secret), false)
  assert.equal(Object.hasOwn(report.identity, 'privateConfig'), false)
  assert.equal(realReportMarkdown(report).includes(secret), false)
  assert.deepEqual(report.identity, reportIdentity)
  assert(realReportMarkdown(report).includes('Actions run: 1234, attempt 2'))
  assert.throws(
    () =>
      evaluateRealReport(fixture('core'), {
        identity: { ...reportIdentity, runAttempt: 0 },
      }),
    /identity/,
  )
})

await test('real failed and deferred cases use fixed safe failure categories and explicit required flags in Markdown', () => {
  const raw = fixture('core')
  fail(first(raw, 'core'), 'timedOut')
  const report = evaluateRealReport(raw)
  assert.equal(
    report.cases.find((item) => item.status === 'timedOut').failureCategory,
    'case-timeout',
  )
  assert.equal(report.cases.find((item) => item.status === 'not-run').failureCategory, 'deferred')
  const text = realReportMarkdown(report)
  assert(text.includes('| Required |'))
  assert(text.includes('case-timeout'))
})

await test('the reporting entry still lists all cases and fails when CI identity evidence is missing', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pact-real-policy-missing-identity-'))
  try {
    await writeFile(join(directory, 'real.json'), JSON.stringify(fixture('core')))
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            'scripts/real-e2e-policy.mjs',
            'core',
            'core',
            directory,
            join(directory, 'missing-identity.json'),
          ],
          {
            cwd: workspace,
            env: {
              ...process.env,
              PACT_REAL_EXECUTION_COMPLETED: 'true',
              PACT_CI_WORKSPACE: directory,
              GITHUB_STEP_SUMMARY: '',
            },
            encoding: 'utf8',
            timeout: 10_000,
          },
        ),
      (error) => error.status === 1,
    )
    const report = JSON.parse(await readFile(join(directory, 'real-summary.json'), 'utf8'))
    assert.equal(report.cases.length, 24)
    assert.equal(report.gatePassed, false)
    assert(report.issues.includes('missing-or-invalid-ci-code-identity'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

await test('the actual CI reporting entry preserves exact source and run metadata through both safe projections', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pact-real-policy-current-identity-'))
  const privateCanary = 'nonfunctional-private-report-extension'
  const identity = { ...reportIdentity, privateConfig: { token: privateCanary } }
  try {
    await writeFile(join(directory, 'real.json'), JSON.stringify(fixture('core')))
    const identityPath = join(directory, 'identity.json')
    await writeFile(identityPath, JSON.stringify(identity))
    execFileSync(
      process.execPath,
      ['scripts/real-e2e-policy.mjs', 'core', 'core', directory, identityPath],
      {
        cwd: workspace,
        env: {
          ...process.env,
          PACT_REAL_EXECUTION_COMPLETED: 'true',
          PACT_CI_WORKSPACE: directory,
          GITHUB_STEP_SUMMARY: '',
        },
        encoding: 'utf8',
        timeout: 10_000,
      },
    )
    const report = JSON.parse(await readFile(join(directory, 'real-summary.json'), 'utf8'))
    assert.equal(report.cases.length, 24)
    assert.equal(report.gatePassed, true)
    assert.deepEqual(report.identity, reportIdentity)
    assert.equal(JSON.stringify(report).includes(privateCanary), false)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

await test('CI report entry rejects local or null metadata while preserving every case and the failure report', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'pact-real-run-kind-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  for (const [index, identity] of [
    null,
    { schemaVersion: 1, kind: 'local', repository: 'mbaxszy7/Pact', sourceSha: 'a'.repeat(40) },
  ].entries()) {
    const directory = join(root, String(index))
    // oxlint-disable-next-line no-await-in-loop -- Each malformed metadata kind owns a separate retained report directory.
    await mkdir(directory)
    // oxlint-disable-next-line no-await-in-loop -- Complete fixture evidence precedes its rejected metadata.
    await writeFile(join(directory, 'real.json'), JSON.stringify(fixture('core')))
    const path = join(directory, 'identity.json')
    // oxlint-disable-next-line no-await-in-loop -- Write only this malformed metadata fixture.
    await writeFile(path, JSON.stringify(identity))
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          ['scripts/real-e2e-policy.mjs', 'core', 'core', directory, path],
          {
            cwd: workspace,
            env: {
              ...process.env,
              PACT_REAL_EXECUTION_COMPLETED: 'true',
              PACT_CI_WORKSPACE: directory,
              GITHUB_STEP_SUMMARY: '',
            },
            timeout: 10000,
            stdio: 'pipe',
          },
        ),
      (error) => error.status === 1,
    )
    // oxlint-disable-next-line no-await-in-loop -- Verify no case inventory was discarded to hide the failed CI metadata.
    const report = JSON.parse(await readFile(join(directory, 'real-summary.json')))
    assert.equal(report.gatePassed, false)
    assert.equal(report.identity, null)
    assert.equal(report.cases.length, 24)
    assert(report.issues.includes('missing-or-invalid-ci-code-identity'))
  }
})

await test('opt-in extended Antigravity case is deferred when not opted in and strictly evaluated when opted in or executed', () => {
  const agyCases = realCases.filter((item) => item.optIn === AGY_COLLAB_OPT_IN)
  assert.equal(agyCases.length, 6)
  for (const agy of agyCases) {
    assert.equal(realCaseRequired({ ...agy, project: 'real' }, 'full', 'darwin', {}), false)
    assert.equal(
      realCaseRequired({ ...agy, project: 'real' }, 'full', 'darwin', { [AGY_COLLAB_OPT_IN]: '1' }),
      true,
    )

    const skippedWhenUnopted = fixture('full')
    const agySpec = skippedWhenUnopted.suites[0].specs.find(
      (spec) => spec.file === agy.path && spec.title === agy.title,
    )
    agySpec.tests[0].status = 'skipped'
    agySpec.tests[0].results[0] = { status: 'skipped', duration: 2 }

    const deferredReport = evaluateRealReport(skippedWhenUnopted, {
      suite: 'full',
      gate: 'full',
      platform: 'darwin',
      env: {},
    })
    const deferredEntry = deferredReport.cases.find(
      (item) => item.path === agy.path && item.title === agy.title,
    )
    assert.equal(deferredEntry.required, false)
    assert.equal(deferredEntry.status, 'not-run')
    assert.equal(deferredEntry.failureCategory, 'deferred')
    assert(deferredEntry.reason.includes('Deferred'))
    assert.equal(deferredReport.gatePassed, true)
    assert.equal(deferredReport.fullSuitePassed, false)

    // When opted in via env, a skipped result fails the full gate:
    const optedInSkipped = evaluateRealReport(skippedWhenUnopted, {
      suite: 'full',
      gate: 'full',
      platform: 'darwin',
      env: { [AGY_COLLAB_OPT_IN]: '1' },
    })
    const optedSkippedEntry = optedInSkipped.cases.find(
      (item) => item.path === agy.path && item.title === agy.title,
    )
    assert.equal(optedSkippedEntry.required, true)
    assert.equal(optedSkippedEntry.status, 'skipped')
    assert.equal(optedInSkipped.gatePassed, false)

    // When executed and failed in the report (even without env opt-in), full gate fails strictly:
    const executedFailure = fixture('full')
    const failedSpec = executedFailure.suites[0].specs.find(
      (spec) => spec.file === agy.path && spec.title === agy.title,
    )
    fail(failedSpec.tests[0], 'failed')
    const failedReport = evaluateRealReport(executedFailure, {
      suite: 'full',
      gate: 'full',
      platform: 'darwin',
      env: {},
    })
    const failedEntry = failedReport.cases.find(
      (item) => item.path === agy.path && item.title === agy.title,
    )
    assert.equal(failedEntry.required, true)
    assert.equal(failedEntry.status, 'failed')
    assert.equal(failedEntry.failureCategory, 'case-failed')
    assert.equal(failedReport.gatePassed, false)
  }
})

await test('agy collaboration gate requires opt-in, exact registered cases without skips/retries, and rejects unexpected cases', () => {
  const synthCases = [
    {
      path: 'tests/e2e/agy-collaboration-real.spec.ts',
      title: 'case-a (Primary agy)',
      tier: 'extended',
      optIn: AGY_COLLAB_OPT_IN,
      scenario: 'collaboration',
    },
    {
      path: 'tests/e2e/agy-collaboration-real.spec.ts',
      title: 'case-b [codex/agy]',
      tier: 'extended',
      optIn: AGY_COLLAB_OPT_IN,
      scenario: 'collaboration',
    },
  ]
  const registeredCollabCases = agyCollaborationRealCases()
  assert.equal(registeredCollabCases.length, 6)
  const defaultGrep = new RegExp(agyCollaborationGrep(), 'u')
  for (const item of registeredCollabCases) {
    assert.ok(
      [
        'tests/e2e/real/agy-collaboration.spec.ts',
        'tests/e2e/real/11-permission-modes-matrix.spec.ts',
      ].includes(item.path),
    )
    const playwrightLabel = ` real ${item.path.replace(/^tests\/e2e\//u, '')} ${item.title} @real @real-extended`
    assert.match(playwrightLabel, defaultGrep)
  }

  const grep = new RegExp(agyCollaborationGrep(synthCases), 'u')
  assert.match(
    ' real agy-collaboration-real.spec.ts case-a (Primary agy) @real @real-extended',
    grep,
  )
  assert.match('agy-collaboration-real.spec.ts case-b [codex/agy]', grep)
  assert.doesNotMatch(' real agy-collaboration-real.spec.ts case-a (Primary agy) extra @real', grep)
  assert.doesNotMatch(' real other.spec.ts case-a (Primary agy) @real', grep)
  assert.throws(() => agyCollaborationGrep([]), /No real Antigravity collaboration E2E cases/u)
  assert.deepEqual(agyCollaborationRealCases([]), [])

  const passReport = {
    errors: [],
    suites: [
      {
        specs: synthCases.map((item) => ({
          file: item.path,
          title: item.title,
          tests: [
            {
              projectName: 'real',
              expectedStatus: 'passed',
              status: 'expected',
              results: [{ status: 'passed', duration: 1200 }],
            },
          ],
        })),
      },
    ],
  }

  assert.equal(
    evaluateAgyCollaborationReport(passReport, {
      cases: synthCases,
      platform: 'darwin',
      env: { [AGY_COLLAB_OPT_IN]: '1' },
    }).gatePassed,
    true,
  )
  assert.equal(
    evaluateAgyCollaborationReport(passReport, {
      cases: synthCases,
      platform: 'darwin',
      env: {},
    }).gatePassed,
    false,
  )

  const missingSecond = {
    errors: [],
    suites: [{ specs: [passReport.suites[0].specs[0]] }],
  }
  assert.equal(
    evaluateAgyCollaborationReport(missingSecond, {
      cases: synthCases,
      platform: 'darwin',
      env: { [AGY_COLLAB_OPT_IN]: '1' },
    }).gatePassed,
    false,
  )

  const skippedReport = structuredClone(passReport)
  skippedReport.suites[0].specs[1].tests[0].status = 'skipped'
  skippedReport.suites[0].specs[1].tests[0].results[0].status = 'skipped'
  assert.equal(
    evaluateAgyCollaborationReport(skippedReport, {
      cases: synthCases,
      platform: 'darwin',
      env: { [AGY_COLLAB_OPT_IN]: '1' },
    }).gatePassed,
    false,
  )

  const retriedReport = structuredClone(passReport)
  retriedReport.suites[0].specs[0].tests[0].results.push({ status: 'passed', duration: 500 })
  assert.equal(
    evaluateAgyCollaborationReport(retriedReport, {
      cases: synthCases,
      platform: 'darwin',
      env: { [AGY_COLLAB_OPT_IN]: '1' },
    }).gatePassed,
    false,
  )

  const unexpectedCaseReport = structuredClone(passReport)
  unexpectedCaseReport.suites[0].specs.push({
    file: 'tests/e2e/other-real.spec.ts',
    title: 'unrelated',
    tests: [
      {
        projectName: 'real',
        expectedStatus: 'passed',
        status: 'expected',
        results: [{ status: 'passed', duration: 1 }],
      },
    ],
  })
  assert.equal(
    evaluateAgyCollaborationReport(unexpectedCaseReport, {
      cases: synthCases,
      platform: 'darwin',
      env: { [AGY_COLLAB_OPT_IN]: '1' },
    }).gatePassed,
    false,
  )
})
