import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import {
  collectUiDiagnostics,
  collectNoCredentialDiagnostics,
  diagnosticLimits,
  evaluateUiReport,
  main,
  uiReportMarkdown,
  writeUiReports,
} from './ci-ui-diagnostics.mjs'

async function fixture(context) {
  const root = await mkdtemp(join(tmpdir(), 'pact-ui-diagnostics-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const source = join(root, 'test-results'),
    output = join(root, 'collected')
  await mkdir(source)
  const addCase = async (name = 'test-case') => {
    const path = join(source, name)
    await mkdir(path)
    return path
  }
  return { root, source, output, addCase }
}

await test('copies only exact no-credential diagnostic names with authentic byte hashes', async (context) => {
  const f = await fixture(context),
    directory = await f.addCase()
  const content = 'Synthetic read-only UI snapshot\n'
  await writeFile(join(directory, 'error-context.md'), content)
  await writeFile(join(directory, 'trace.zip'), Buffer.from([0x50, 0x4b, 0, 1]))
  await writeFile(join(directory, 'auth.json'), 'synthetic-ignored-auth')
  const report = await collectUiDiagnostics(f.source, f.output)
  assert.equal(report.sourcePresent, true)
  assert.equal(report.files.length, 2)
  assert.equal(report.totalBytes, Buffer.byteLength(content) + 4)
  assert.deepEqual(
    report.files.find((file) => file.path.endsWith('error-context.md')),
    {
      path: 'test-case/error-context.md',
      bytes: Buffer.byteLength(content),
      sha256: createHash('sha256').update(content).digest('hex'),
    },
  )
  assert.equal(await readFile(join(f.output, 'test-case/error-context.md'), 'utf8'), content)
  await assert.rejects(readFile(join(f.output, 'test-case/auth.json')), { code: 'ENOENT' })
  assert.deepEqual(JSON.parse(await readFile(join(f.output, 'inventory.json'), 'utf8')), report)
})

await test('keeps an explicit empty inventory when a prior build failed before Playwright existed', async (context) => {
  const f = await fixture(context)
  await rm(f.source, { recursive: true })
  assert.deepEqual(await collectUiDiagnostics(f.source, f.output), {
    files: [],
    sourcePresent: false,
  })
})

await test('preserves the actual Electron target state and bounded screenshot within shared capacity', async (context) => {
  const f = await fixture(context),
    directory = await f.addCase()
  const state = '{"schemaVersion":1,"composers":0,"dialogs":1}',
    png = Buffer.from([0x89, 0x50, 0x4e, 0x47])
  await writeFile(join(directory, 'electron-state.json'), state)
  await writeFile(join(directory, 'electron-failure.png'), png)
  const report = await collectUiDiagnostics(f.source, f.output, { lane: 'extended' })
  assert.equal(report.totalBytes, Buffer.byteLength(state) + png.length)
  assert.equal(report.files.length, 2)
  assert.equal(await readFile(join(f.output, 'test-case/electron-state.json'), 'utf8'), state)
  assert.deepEqual(await readFile(join(f.output, 'test-case/electron-failure.png')), png)
  const oversized = join(f.root, 'oversized')
  await truncate(join(directory, 'electron-state.json'), 4097)
  await assert.rejects(collectUiDiagnostics(f.source, oversized), /bounded regular file/)
  await assert.rejects(readFile(join(oversized, 'inventory.json')), { code: 'ENOENT' })
})

await test('preserves existing output and refuses contained output paths including two-dot names', async (context) => {
  const f = await fixture(context)
  await mkdir(f.output)
  await writeFile(join(f.output, 'recovery.txt'), 'preserve')
  await assert.rejects(collectUiDiagnostics(f.source, f.output), { code: 'EEXIST' })
  assert.equal(await readFile(join(f.output, 'recovery.txt'), 'utf8'), 'preserve')
  await assert.rejects(
    collectUiDiagnostics(f.source, join(f.source, '..notes')),
    /separate explicit/,
  )
  await assert.rejects(collectUiDiagnostics(f.source, f.root), /separate explicit/)
  await assert.rejects(collectUiDiagnostics('relative/test-results', f.output), /separate explicit/)
})

await test('refuses linked cases and linked files while retaining the source and outside data', async (context) => {
  const f = await fixture(context)
  const outside = join(f.root, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'error-context.md'), 'preserve outside')
  await symlink(outside, join(f.source, 'linked-case'), 'dir')
  await assert.rejects(collectUiDiagnostics(f.source, f.output), /symlinks/)
  assert.equal(await readFile(join(outside, 'error-context.md'), 'utf8'), 'preserve outside')
  await assert.rejects(readFile(join(f.output, 'inventory.json')), { code: 'ENOENT' })
  await rm(join(f.source, 'linked-case'))
  const directory = await f.addCase()
  await symlink(join(outside, 'error-context.md'), join(directory, 'error-context.md'), 'file')
  await assert.rejects(collectUiDiagnostics(f.source, f.output), /non-file/)
  assert.equal(await readFile(join(outside, 'error-context.md'), 'utf8'), 'preserve outside')
})

await test('does not upload oversized context or trace files and removes its incomplete collection', async (context) => {
  const f = await fixture(context),
    directory = await f.addCase()
  const path = join(directory, 'trace.zip')
  await writeFile(path, '')
  await truncate(path, diagnosticLimits.traceBytes + 1)
  await assert.rejects(collectUiDiagnostics(f.source, f.output), /bounded regular file/)
  await assert.rejects(readFile(join(f.output, 'inventory.json')), { code: 'ENOENT' })
  await rm(path)
  await writeFile(
    join(directory, 'error-context.md'),
    'x'.repeat(diagnosticLimits.contextBytes + 1),
  )
  await assert.rejects(collectUiDiagnostics(f.source, f.output), /bounded regular file/)
})

await test('retains a fixed total byte bound across cases without truncating the final trace', async (context) => {
  const f = await fixture(context)
  for (let index = 0; index < 3; index++) {
    // oxlint-disable-next-line no-await-in-loop -- Establish three independent owned case files before the one collector call.
    const directory = await f.addCase(`test-${index}`)
    const path = join(directory, 'trace.zip')
    // oxlint-disable-next-line no-await-in-loop -- Create the explicit sparse file before setting its physical size.
    await writeFile(path, '')
    // oxlint-disable-next-line no-await-in-loop -- Each source remains within its individual bound but the group exceeds the total.
    await truncate(path, diagnosticLimits.traceBytes)
  }
  await assert.rejects(collectUiDiagnostics(f.source, f.output), /bounded regular file/)
  await assert.rejects(readFile(join(f.output, 'inventory.json')), { code: 'ENOENT' })
})

await test('bounds case enumeration even when unrelated files would otherwise be ignored', async (context) => {
  const f = await fixture(context),
    directory = await f.addCase()
  await Promise.all(
    Array.from({ length: 9 }, (_, index) => writeFile(join(directory, `ignored-${index}`), '')),
  )
  await assert.rejects(collectUiDiagnostics(f.source, f.output), /entry bound/)
})

await test('CLI admission requires an explicitly uncredentialed GitHub lane', async () => {
  await assert.rejects(
    main(['--source', '/tmp/test-results', '--output', '/tmp/output'], {}),
    /no-credential/,
  )
  await assert.rejects(
    main(['--source', '/tmp/test-results', '--output', '/tmp/output'], {
      GITHUB_ACTIONS: 'true',
      PACT_CI_DIAGNOSTIC_LANE: 'real',
    }),
    /no-credential/,
  )
})

await test('two lanes share the original total byte cap and preserve a completed first collection when the second exceeds it', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'pact-two-lane-cap-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const evidence = join(root, 'evidence'),
    output = join(root, 'output')
  await mkdir(join(evidence, 'golden/test-results/first'), { recursive: true })
  await mkdir(join(evidence, 'extended/test-results/second'), { recursive: true })
  const first = join(evidence, 'golden/test-results/first/trace.zip')
  const second = join(evidence, 'extended/test-results/second/trace.zip')
  await writeFile(first, '')
  await truncate(first, diagnosticLimits.traceBytes)
  await writeFile(second, '')
  await truncate(second, diagnosticLimits.traceBytes)
  await writeFile(join(evidence, 'extended/test-results/second/error-context.md'), 'over total cap')
  await assert.rejects(collectNoCredentialDiagnostics(evidence, output), /bounded regular file/)
  assert.equal(
    (await readFile(join(output, 'golden/first/trace.zip'))).length,
    diagnosticLimits.traceBytes,
  )
  const inventory = JSON.parse(await readFile(join(output, 'inventory.json'), 'utf8'))
  assert.equal(inventory.complete, false)
  assert.equal(inventory.failedLane, 'extended')
  assert.equal(inventory.totalBytes, diagnosticLimits.traceBytes)
  assert.equal(inventory.lanes[0].lane, 'golden')
  assert.equal((await readFile(first)).length, diagnosticLimits.traceBytes)
  assert.equal((await readFile(second)).length, diagnosticLimits.traceBytes)
})

await test('accepts exactly 32 MiB across two complete traces without truncation or per-lane budget doubling', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'pact-two-lane-exact-cap-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const evidence = join(root, 'evidence'),
    output = join(root, 'output')
  for (const lane of ['golden', 'extended']) {
    const directory = join(evidence, lane, 'test-results/only-case')
    // oxlint-disable-next-line no-await-in-loop -- Create both independently scoped explicit no-credential lane roots.
    await mkdir(directory, { recursive: true })
    // oxlint-disable-next-line no-await-in-loop -- Keep a complete fixed-size source for descriptor-bound copying.
    await writeFile(join(directory, 'trace.zip'), '')
    // oxlint-disable-next-line no-await-in-loop -- Each complete trace is within the unchanged individual 16 MiB limit.
    await truncate(join(directory, 'trace.zip'), diagnosticLimits.traceBytes)
  }
  const inventory = await collectNoCredentialDiagnostics(evidence, output)
  assert.equal(inventory.complete, true)
  assert.equal(inventory.totalBytes, diagnosticLimits.totalBytes)
  assert.equal(inventory.totalFiles, 2)
  for (const lane of ['golden', 'extended']) {
    // oxlint-disable-next-line no-await-in-loop -- Verify no trace was truncated to satisfy the cross-lane total.
    const trace = await readFile(join(output, lane, 'only-case/trace.zip'))
    assert.equal(trace.length, diagnosticLimits.traceBytes)
  }
})

await test('aggregation also collects uncredentialed combined lane output within the shared 32 MiB cap', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'pact-uncredentialed-lane-cap-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const evidence = join(root, 'evidence'),
    output = join(root, 'output')
  await mkdir(join(evidence, 'uncredentialed/test-results/only-case'), { recursive: true })
  await writeFile(
    join(evidence, 'uncredentialed/test-results/only-case/error-context.md'),
    'combined lane failure',
  )
  const inventory = await collectNoCredentialDiagnostics(evidence, output)
  assert.equal(inventory.complete, true)
  assert.equal(inventory.totalFiles, 1)
  assert.deepEqual(
    inventory.lanes.map((item) => item.lane),
    ['golden', 'extended', 'uncredentialed'],
  )
  assert.equal(
    await readFile(join(output, 'uncredentialed/only-case/error-context.md'), 'utf8'),
    'combined lane failure',
  )
})

await test('aggregation refuses real/unknown directories, symlinked lanes and capacity inflation before copying', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'pact-diagnostic-lane-guard-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const evidence = join(root, 'evidence'),
    output = join(root, 'output')
  await mkdir(join(evidence, 'real'), { recursive: true })
  await assert.rejects(collectNoCredentialDiagnostics(evidence, output), /explicit no-credential/)
  await rm(join(evidence, 'real'), { recursive: true })
  await writeFile(join(evidence, 'real.json'), '{}')
  await assert.rejects(collectNoCredentialDiagnostics(evidence, output), /explicit no-credential/)
  await rm(join(evidence, 'real.json'))
  await mkdir(join(evidence, 'unknown'))
  await assert.rejects(collectNoCredentialDiagnostics(evidence, output), /explicit no-credential/)
  await rm(join(evidence, 'unknown'), { recursive: true })
  const outside = join(root, 'outside')
  await mkdir(outside)
  await symlink(outside, join(evidence, 'golden'), 'dir')
  await assert.rejects(collectNoCredentialDiagnostics(evidence, output), /regular contained/)
  await assert.rejects(
    collectUiDiagnostics(join(root, 'test-results'), output, { lane: 'real' }),
    /no-credential/,
  )
  await assert.rejects(
    collectUiDiagnostics(join(root, 'test-results'), output, {
      remainingBytes: diagnosticLimits.totalBytes + 1,
    }),
    /bounded/,
  )
  await assert.rejects(
    main(['--evidence', evidence, '--output', output], {
      GITHUB_ACTIONS: 'true',
      PACT_CI_DIAGNOSTIC_LANE: 'real',
    }),
    /no-credential/,
  )
})

await test('two lanes also share the existing case/path capacity and cannot overwrite an old collection', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'pact-two-lane-case-cap-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const evidence = join(root, 'evidence'),
    output = join(root, 'output')
  await mkdir(join(evidence, 'golden/test-results'), { recursive: true })
  await mkdir(join(evidence, 'extended/test-results/overflow-case'), { recursive: true })
  await Promise.all(
    Array.from({ length: diagnosticLimits.cases }, (_, index) =>
      mkdir(join(evidence, 'golden/test-results', `case-${index}`)),
    ),
  )
  await assert.rejects(collectNoCredentialDiagnostics(evidence, output), /case bound/)
  const inventory = JSON.parse(await readFile(join(output, 'inventory.json'), 'utf8'))
  assert.equal(inventory.totalCases, diagnosticLimits.cases)
  assert.equal(inventory.complete, false)
  await writeFile(join(output, 'recovery.txt'), 'retain first collection')
  await assert.rejects(collectNoCredentialDiagnostics(evidence, output), { code: 'EEXIST' })
  assert.equal(await readFile(join(output, 'recovery.txt'), 'utf8'), 'retain first collection')
})

const reportFixture = (lane = 'golden') => ({
  suites: [
    {
      specs: [
        {
          file:
            lane === 'golden'
              ? 'golden/01-launch-and-db-migration.spec.ts'
              : 'extended/workspace-shell.spec.ts',
          title: 'opens the controlled native window',
          tests: [
            {
              projectName: lane,
              expectedStatus: 'passed',
              status: 'expected',
              results: [{ status: 'passed', duration: 12 }],
            },
          ],
        },
      ],
    },
  ],
  errors: [],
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
const reportOptions = {
  lane: 'golden',
  inventory: reportFixture(),
  workspace: '/workspace/Pact',
  identity: reportIdentity,
  execution: 'completed',
  platform: 'darwin',
  architecture: 'arm64',
}

await test('no-credential reports compute strict gatePassed and fixed categories without raw output or attachments', () => {
  const passed = evaluateUiReport(reportFixture(), reportOptions)
  assert.equal(passed.gatePassed, true)
  const raw = reportFixture(),
    secret = 'synthetic-private-report-output'
  const result = raw.suites[0].specs[0].tests[0]
  Object.assign(result.results[0], {
    status: 'timedOut',
    error: { message: secret, stack: secret },
    stdout: [{ text: secret }],
    attachments: [{ path: secret }],
  })
  raw.config = { secret }
  const report = evaluateUiReport(raw, reportOptions)
  assert.equal(report.gatePassed, false)
  assert.equal(report.cases[0].status, 'timedOut')
  assert.equal(report.cases[0].durationMs, 12)
  assert.equal(report.cases[0].failureCategory, 'case-timeout')
  assert.equal((JSON.stringify(report) + uiReportMarkdown(report)).includes(secret), false)
  assert.deepEqual(report.identity, reportIdentity)
})

await test('missing and cancelled executions retain every discovered case and never pass the gate', () => {
  const report = evaluateUiReport(null, { ...reportOptions, execution: 'unavailable' })
  assert.equal(report.gatePassed, false)
  assert.equal(report.cases.length, 1)
  assert.equal(report.cases[0].status, 'not-run')
  assert(report.issues.includes('runner-or-preparation-failed'))
  assert(report.issues.includes('missing-or-invalid-execution-evidence'))
  assert.equal(report.counts.passed, 0)
  const repeated = reportFixture()
  repeated.suites[0].specs[0].tests[0].results.push({ status: 'passed', duration: 1 })
  const repeatedReport = evaluateUiReport(repeated, reportOptions)
  assert.equal(repeatedReport.gatePassed, false)
  assert(repeatedReport.issues.includes('missing-result-or-retries'))
})

await test('core CI lists deferred extended cases without inventing passes or passing the lane gate', () => {
  const report = evaluateUiReport(null, {
    ...reportOptions,
    scope: 'core',
    execution: 'deferred',
  })
  assert.deepEqual(report.issues, [])
  assert.equal(report.scope, 'core')
  assert.equal(report.gatePassed, false)
  assert.equal(report.counts.passed, 0)
  assert.equal(report.counts['not-run'], 1)
  assert.deepEqual(
    report.cases.map(({ tier, required, status, failureCategory }) => ({
      tier,
      required,
      status,
      failureCategory,
    })),
    [{ tier: 'extended', required: false, status: 'not-run', failureCategory: 'deferred' }],
  )
  assert(uiReportMarkdown(report).includes('deferred cases never pass'))
})

await test('deferral cannot excuse invalid identity, discovery, unexpected evidence or an unavailable selected run', () => {
  const options = { ...reportOptions, scope: 'core', execution: 'deferred' }
  assert(
    evaluateUiReport(null, { ...options, identity: null }).issues.includes(
      'missing-or-invalid-ci-code-identity',
    ),
  )
  assert(
    evaluateUiReport(null, { ...options, inventory: null }).issues.includes(
      'missing-or-invalid-discovery-inventory',
    ),
  )
  assert(
    evaluateUiReport(reportFixture(), options).issues.includes(
      'unexpected-evidence-for-deferred-lane',
    ),
  )
  assert(
    evaluateUiReport(null, { ...options, execution: 'unavailable' }).issues.includes(
      'runner-or-preparation-failed',
    ),
  )
  assert.throws(() => evaluateUiReport(null, { ...options, scope: 'full' }), /Invalid/)
  assert(
    evaluateUiReport(null, {
      ...options,
      identity: { ...reportIdentity, runAttempt: 0 },
    }).issues.includes('missing-or-invalid-ci-code-identity'),
  )
})

await test('CI report entry enforces strict gatePassed on full scope and preserves deferred inventories on core scope', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'pact-ui-deferred-reports-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const identityPath = join(root, 'identity.json'),
    inventoryPath = join(root, 'inventory.json')
  await writeFile(identityPath, JSON.stringify(reportIdentity))
  await writeFile(
    inventoryPath,
    JSON.stringify({
      suites: [...reportFixture('golden').suites, ...reportFixture('extended').suites],
    }),
  )
  const source = {
    GITHUB_ACTIONS: 'true',
    PACT_CI_DIAGNOSTIC_LANE: 'uncredentialed',
    PACT_E2E_REPORT_SCOPE: 'core',
  }
  const args = (evidence, inventory) => [
    '--reports',
    '--evidence',
    evidence,
    '--workspace',
    root,
    '--identity',
    identityPath,
    '--inventory',
    inventory,
  ]
  const evidence = join(root, 'valid')
  await main(args(evidence, inventoryPath), source)
  for (const lane of ['golden', 'extended']) {
    // oxlint-disable-next-line no-await-in-loop -- Check the independently persisted lane reports.
    const report = JSON.parse(await readFile(join(evidence, `${lane}-summary.json`), 'utf8'))
    assert.deepEqual(report.issues, [])
    assert.equal(report.execution, 'deferred')
    assert.equal(report.gatePassed, false)
    assert.equal(report.cases[0].required, false)
    assert.equal(report.cases[0].failureCategory, 'deferred')
  }
  const passingEvidence = join(root, 'passing-full')
  await mkdir(passingEvidence)
  await writeFile(join(passingEvidence, 'golden.json'), JSON.stringify(reportFixture('golden')))
  await main(args(passingEvidence, inventoryPath), {
    GITHUB_ACTIONS: 'true',
    PACT_CI_DIAGNOSTIC_LANE: 'uncredentialed',
    PACT_NO_CREDENTIAL_LANES: 'golden',
    PACT_E2E_REPORT_SCOPE: 'full',
    PACT_GOLDEN_EXECUTION_COMPLETED: 'true',
  })
  const failedFullEvidence = join(root, 'failed-full')
  await mkdir(failedFullEvidence)
  const failedRaw = reportFixture('golden')
  failedRaw.suites[0].specs[0].tests[0].results[0].status = 'failed'
  await writeFile(join(failedFullEvidence, 'golden.json'), JSON.stringify(failedRaw))
  await assert.rejects(
    main(args(failedFullEvidence, inventoryPath), {
      GITHUB_ACTIONS: 'true',
      PACT_CI_DIAGNOSTIC_LANE: 'uncredentialed',
      PACT_NO_CREDENTIAL_LANES: 'golden',
      PACT_E2E_REPORT_SCOPE: 'full',
      PACT_GOLDEN_EXECUTION_COMPLETED: 'true',
    }),
    /verdict failed/,
  )
  await assert.rejects(
    main(args(join(root, 'invalid'), join(root, 'absent.json')), source),
    /authentic identity and complete discovery/,
  )
  const unexpected = join(root, 'unexpected')
  await mkdir(unexpected)
  await writeFile(join(unexpected, 'golden.json'), '{invalid')
  await assert.rejects(main(args(unexpected, inventoryPath), source), /unreadable evidence/)
})

await test('candidate-controlled unknown titles and identity extensions cannot enter public report text', () => {
  const secret = 'synthetic-untrusted-case-title',
    raw = reportFixture()
  raw.suites[0].specs[0].title = secret
  const report = evaluateUiReport(raw, {
    ...reportOptions,
    identity: { ...reportIdentity, extra: secret },
  })
  assert.equal(report.gatePassed, false)
  assert(report.issues.includes('case-absent-from-discovery-inventory'))
  assert.equal(report.cases[0].status, 'not-run')
  assert.equal(report.cases[1].title, 'Unclassified case 1')
  assert.equal((JSON.stringify(report) + uiReportMarkdown(report)).includes(secret), false)
})

await test('native Windows-only appearance is declared non-applicable on macOS without treating another skip as success', () => {
  const raw = reportFixture()
  raw.suites[0].specs[0].file = 'golden/15-appearance.spec.ts'
  raw.suites[0].specs[0].title =
    'Windows keeps page Alpha and native controls while Solid remains opaque'
  raw.suites[0].specs[0].tests[0].results[0].status = 'skipped'
  const report = evaluateUiReport(raw, { ...reportOptions, inventory: structuredClone(raw) })
  assert.equal(report.cases[0].status, 'not-applicable')
  assert.equal(report.cases[0].required, false)
  const windows = evaluateUiReport(raw, {
    ...reportOptions,
    inventory: structuredClone(raw),
    platform: 'win32',
    architecture: 'x64',
  })
  assert.equal(windows.cases[0].status, 'skipped')
  assert.equal(windows.cases[0].required, true)
  assert.equal(windows.gatePassed, false)
})

await test('both native lane reports persist even when the second lane did not start, and Actions summary points to reports and diagnostics', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'pact-ui-reports-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const evidence = join(root, 'evidence'),
    identityPath = join(root, 'identity.json'),
    inventoryPath = join(root, 'inventory.json'),
    summary = join(root, 'summary.md')
  await mkdir(evidence)
  const inventory = {
    suites: [...reportFixture('golden').suites, ...reportFixture('extended').suites],
  }
  await writeFile(identityPath, JSON.stringify(reportIdentity))
  await writeFile(inventoryPath, JSON.stringify(inventory))
  await writeFile(join(evidence, 'golden.json'), JSON.stringify(reportFixture('golden')))
  const reports = await writeUiReports({
    evidence,
    workspace: root,
    identityPath,
    inventoryPath,
    summary,
    execution: { golden: 'completed' },
    platform: 'darwin',
    architecture: 'arm64',
  })
  await assert.rejects(
    writeUiReports({
      evidence: join(root, 'mismatched-attempt'),
      workspace: root,
      identityPath,
      inventoryPath,
      runAttempt: 3,
    }),
    /attempt differs/,
  )
  assert.equal(reports.length, 2)
  assert.equal(reports[0].report.gatePassed, true)
  assert.equal(reports[1].report.gatePassed, false)
  assert.equal(reports[1].report.cases[0].status, 'not-run')
  const text = await readFile(summary, 'utf8')
  assert(text.includes('golden-summary.md'))
  assert(text.includes('extended-summary.md'))
  assert(text.includes('ui-diagnostics-'))
  assert(text.includes('directory `golden/`'))
  assert(text.includes('directory `extended/`'))
  assert(text.includes('retained for 14 days'))
  for (const report of reports) {
    assert.equal(
      // oxlint-disable-next-line no-await-in-loop -- Confirm both independent persisted results after their single writer completed.
      (await readFile(join(report.directory, report.report.reportFiles.markdown), 'utf8')).includes(
        report.report.reportFiles.localDirectory,
      ),
      true,
    )
  }
})

await test('CI reports use the same native run projection for Stable and Dev and reject removed identity modes', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'pact-run-ui-reports-'))
  context.after(() => rm(root, { recursive: true, force: true }))
  const evidence = join(root, 'evidence'),
    identityPath = join(root, 'identity.json'),
    inventoryPath = join(root, 'inventory.json'),
    summary = join(root, 'summary.md'),
    secret = 'synthetic-private-state-extension'
  await mkdir(evidence)
  await writeFile(identityPath, JSON.stringify({ ...reportIdentity, privateExtension: secret }))
  await writeFile(
    inventoryPath,
    JSON.stringify({
      suites: [...reportFixture('golden').suites, ...reportFixture('extended').suites],
    }),
  )
  await writeFile(join(evidence, 'golden.json'), JSON.stringify(reportFixture('golden')))
  const reports = await writeUiReports({
    evidence,
    workspace: root,
    identityPath,
    inventoryPath,
    summary,
    execution: { golden: 'completed' },
    platform: 'darwin',
    architecture: 'arm64',
    runAttempt: 2,
  })
  assert.deepEqual(reports[0].report.identity, reportIdentity)
  assert.equal(Object.hasOwn(reports[0].report, 'identityKind'), false)
  assert.equal(reports[1].report.cases[0].status, 'not-run')
  assert.equal(reports[0].report.reportFiles.artifactName, 'e2e-darwin-arm64-a2')
  assert.equal(reports[0].report.diagnosticArtifact, 'ui-diagnostics-darwin-arm64-a2')
  const text = await readFile(summary, 'utf8')
  assert(text.includes('Actions run: 1234, attempt 2'))
  assert.equal(text.includes('undefined'), false)
  assert.equal(text.includes(secret) || JSON.stringify(reports).includes(secret), false)
  const args = [
    '--reports',
    '--release',
    '--evidence',
    join(root, 'removed'),
    '--workspace',
    root,
    '--identity',
    identityPath,
    '--inventory',
    inventoryPath,
  ]
  await assert.rejects(
    main(args, { GITHUB_ACTIONS: 'true', PACT_CI_DIAGNOSTIC_LANE: 'uncredentialed' }),
    /explicit no-credential/,
  )
})

await test('inventory and execution accept absolute case paths from the same checkout', () => {
  const inventory = reportFixture(),
    raw = reportFixture(),
    local = inventory.suites[0].specs[0].file
  inventory.suites[0].specs[0].file = `/workspace/Pact/tests/e2e/${local}`
  raw.suites[0].specs[0].file = `/workspace/Pact/tests/e2e/${local}`
  const report = evaluateUiReport(raw, {
    ...reportOptions,
    inventory,
    workspace: '/workspace/Pact',
  })
  assert.equal(report.gatePassed, true)
  assert.equal(report.cases[0].status, 'passed')
  assert.equal(report.issues.includes('missing-or-invalid-discovery-inventory'), false)
  assert.equal(report.issues.includes('case-absent-from-discovery-inventory'), false)
})
