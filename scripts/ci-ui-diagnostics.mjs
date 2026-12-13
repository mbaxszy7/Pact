import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, realpath, rm, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'

import {
  publicReportIdentity,
  readCiReportIdentity,
  readE2EJson,
  reportIdentityMarkdown,
  writeE2EReport,
} from './e2e-report.mjs'
import { isScriptEntry } from './script-entry.mjs'

export const diagnosticLimits = Object.freeze({
  cases: 128,
  entriesPerCase: 8,
  files: 128,
  contextBytes: 256 * 1024,
  traceBytes: 16 * 1024 * 1024,
  screenshotBytes: 8 * 1024 * 1024,
  totalBytes: 32 * 1024 * 1024,
})

function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino
}

function contains(parent, child) {
  const local = relative(parent, child)
  return !local || (local !== '..' && !local.startsWith(`..${sep}`) && !isAbsolute(local))
}

async function unchangedDirectory(path, expected) {
  const actual = await lstat(path)
  if (!actual.isDirectory() || actual.isSymbolicLink() || !sameIdentity(actual, expected))
    throw new Error('UI diagnostic directory identity changed')
}

async function copyDiagnostic(source, target, limit) {
  const identity = await lstat(source)
  if (!identity.isFile() || identity.isSymbolicLink() || identity.size > limit)
    throw new Error('UI diagnostic is not a bounded regular file')
  const input = await open(
    source,
    constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW),
  )
  let output
  try {
    const initial = await input.stat()
    if (!initial.isFile() || !sameIdentity(initial, identity) || initial.size !== identity.size)
      throw new Error('UI diagnostic file identity changed before reading')
    output = await open(target, 'wx', 0o600)
    const buffer = Buffer.alloc(64 * 1024)
    const digest = createHash('sha256')
    let bytes = 0
    while (true) {
      // oxlint-disable-next-line no-await-in-loop -- Copy the same bounded descriptor in order, including its EOF proof.
      const read = await input.read(buffer, 0, Math.min(buffer.length, limit - bytes + 1), bytes)
      if (!read.bytesRead) break
      bytes += read.bytesRead
      if (bytes > limit) throw new Error('UI diagnostic grew beyond its byte bound')
      digest.update(buffer.subarray(0, read.bytesRead))
      let written = 0
      while (written < read.bytesRead) {
        // oxlint-disable-next-line no-await-in-loop -- Complete partial writes without recopying the source file or retrying an uncertain publication.
        const result = await output.write(buffer, written, read.bytesRead - written)
        if (!result.bytesWritten) throw new Error('UI diagnostic copy made no progress')
        written += result.bytesWritten
      }
    }
    const final = await input.stat()
    const current = await lstat(source)
    if (
      !current.isFile() ||
      current.isSymbolicLink() ||
      !sameIdentity(current, initial) ||
      !sameIdentity(final, initial) ||
      final.size !== initial.size ||
      final.mtimeMs !== initial.mtimeMs ||
      final.ctimeMs !== initial.ctimeMs ||
      bytes !== initial.size
    )
      throw new Error('UI diagnostic changed during copying')
    return { bytes, sha256: digest.digest('hex') }
  } finally {
    try {
      await input.close()
    } finally {
      await output?.close()
    }
  }
}

const NO_CREDENTIAL_LANES = Object.freeze(['golden', 'extended'])
const DIAGNOSTIC_LANES = Object.freeze(['golden', 'extended', 'uncredentialed'])

function isNoCredentialCaseApplicable(lane, path, title, platform) {
  if (
    lane === 'golden' &&
    path === 'tests/e2e/golden/15-appearance.spec.ts' &&
    title === 'Windows keeps page Alpha and native controls while Solid remains opaque'
  ) {
    return platform === 'win32'
  }
  if (
    lane === 'golden' &&
    ((path === 'tests/e2e/golden/15-appearance.spec.ts' &&
      (title === 'macOS page Alpha follows transparency strength while Solid stays opaque' ||
        title ===
          'macOS changes material in the same window without a restart notice and restores it on cold launch')) ||
      path === 'tests/e2e/golden/14-remote-control-and-usage-scope.spec.ts' ||
      path === 'tests/e2e/golden/17-provider-usage.spec.ts')
  ) {
    return platform !== 'win32'
  }
  if (
    lane === 'extended' &&
    (path === 'tests/e2e/extended/native-presentation.spec.ts' ||
      path === 'tests/e2e/extended/native-session-navigation.spec.ts' ||
      path === 'tests/e2e/extended/project-context.spec.ts' ||
      (path === 'tests/e2e/extended/session-notifications.spec.ts' &&
        title.startsWith('macOS Dock badge')))
  ) {
    return platform === 'darwin'
  }
  return true
}

/** Collect only named Playwright failure files from a no-credential executor. */
export async function collectUiDiagnostics(
  source,
  output,
  {
    remainingBytes = diagnosticLimits.totalBytes,
    remainingCases = diagnosticLimits.cases,
    remainingFiles = diagnosticLimits.files,
    lane,
  } = {},
) {
  if (
    (lane !== undefined && !DIAGNOSTIC_LANES.includes(lane)) ||
    !Number.isSafeInteger(remainingBytes) ||
    remainingBytes < 0 ||
    remainingBytes > diagnosticLimits.totalBytes ||
    !Number.isSafeInteger(remainingCases) ||
    remainingCases < 0 ||
    remainingCases > diagnosticLimits.cases ||
    !Number.isSafeInteger(remainingFiles) ||
    remainingFiles < 0 ||
    remainingFiles > diagnosticLimits.files
  )
    throw new Error('UI diagnostics need bounded no-credential lane capacity')
  if (
    !isAbsolute(source) ||
    !isAbsolute(output) ||
    basename(source) !== 'test-results' ||
    [source, output].some((path) => Buffer.byteLength(path) > 4096 || /[\r\n\0]/u.test(path)) ||
    contains(source, output) ||
    contains(output, source)
  )
    throw new Error('UI diagnostics need separate explicit source and output directories')
  // This directory is exclusively task-created. Existing evidence is never replaced.
  await mkdir(output, { mode: 0o700 })
  const records = []
  let totalBytes = 0
  let cases = 0
  let input
  try {
    let root
    try {
      root = await lstat(source)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      const inventory = { files: [], sourcePresent: false, ...(lane ? { lane } : {}) }
      await writeFile(join(output, 'inventory.json'), `${JSON.stringify(inventory)}\n`, {
        flag: 'wx',
        mode: 0o600,
      })
      return inventory
    }
    if (!root.isDirectory() || root.isSymbolicLink())
      throw new Error('UI diagnostic root must be a regular directory')
    const canonical = await realpath(source)
    input = await opendir(source)
    let rootEntries = 0
    for await (const entry of input) {
      rootEntries++
      if (rootEntries > remainingCases + 8)
        throw new Error('UI diagnostic root exceeds its entry bound')
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      if (entry.isSymbolicLink()) throw new Error('UI diagnostic directories cannot be symlinks')
      if (!/^[a-z\d._-]{1,160}$/iu.test(entry.name))
        throw new Error('UI diagnostic case name exceeds its path bound')
      cases++
      if (cases > remainingCases) throw new Error('UI diagnostics exceed their case bound')
      const directory = join(source, entry.name)
      const identity = await lstat(directory)
      if (
        !identity.isDirectory() ||
        identity.isSymbolicLink() ||
        (await realpath(directory)) !== join(canonical, entry.name)
      )
        throw new Error('UI diagnostic case escaped its source directory')
      const contents = await opendir(directory)
      let entries = 0
      for await (const file of contents) {
        entries++
        if (entries > diagnosticLimits.entriesPerCase)
          throw new Error('UI diagnostic case exceeds its entry bound')
        if (
          ![
            'error-context.md',
            'trace.zip',
            'electron-state.json',
            'electron-failure.png',
          ].includes(file.name)
        )
          continue
        if (!file.isFile() || file.isSymbolicLink())
          throw new Error('UI diagnostics cannot contain non-file sources')
        if (records.length >= remainingFiles)
          throw new Error('UI diagnostics exceed their file bound')
        const targetDirectory = join(output, entry.name)
        await mkdir(targetDirectory, { recursive: true, mode: 0o700 })
        const copied = await copyDiagnostic(
          join(directory, file.name),
          join(targetDirectory, file.name),
          Math.min(
            file.name === 'trace.zip'
              ? diagnosticLimits.traceBytes
              : file.name === 'electron-failure.png'
                ? diagnosticLimits.screenshotBytes
                : file.name === 'electron-state.json'
                  ? 4096
                  : diagnosticLimits.contextBytes,
            remainingBytes - totalBytes,
          ),
        )
        totalBytes += copied.bytes
        records.push({ path: `${entry.name}/${file.name}`, ...copied })
      }
      await unchangedDirectory(directory, identity)
    }
    await unchangedDirectory(source, root)
    const inventory = {
      files: records,
      sourcePresent: true,
      totalBytes,
      caseCount: cases,
      ...(lane ? { lane } : {}),
    }
    await writeFile(join(output, 'inventory.json'), `${JSON.stringify(inventory)}\n`, {
      flag: 'wx',
      mode: 0o600,
    })
    return inventory
  } catch (error) {
    await rm(output, { recursive: true, force: true })
    throw error
  }
}

/** Both no-credential lanes share the original byte, file and case budgets. */
export async function collectNoCredentialDiagnostics(evidence, output) {
  if (
    !isAbsolute(evidence) ||
    !isAbsolute(output) ||
    [evidence, output].some((path) => Buffer.byteLength(path) > 4096 || /[\r\n\0]/u.test(path)) ||
    contains(evidence, output) ||
    contains(output, evidence)
  )
    throw new Error('UI diagnostics need separate explicit evidence and output directories')
  let root, canonical
  const laneDirectories = new Map()
  try {
    root = await lstat(evidence)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (root) {
    if (!root.isDirectory() || root.isSymbolicLink())
      throw new Error('UI diagnostic evidence must be a regular directory')
    canonical = await realpath(evidence)
    const entries = await opendir(evidence)
    let count = 0
    for await (const entry of entries) {
      if (++count > 8) throw new Error('UI diagnostic evidence exceeds its entry bound')
      if (DIAGNOSTIC_LANES.includes(entry.name)) {
        const path = join(evidence, entry.name)
        const identity = await lstat(path)
        if (
          !identity.isDirectory() ||
          identity.isSymbolicLink() ||
          (await realpath(path)) !== join(canonical, entry.name)
        )
          throw new Error('UI diagnostic lane must be a regular contained directory')
        laneDirectories.set(entry.name, identity)
      } else if (
        !/^(golden|extended|uncredentialed)(-summary)?\.(json|md)$/u.test(entry.name) ||
        !entry.isFile() ||
        entry.isSymbolicLink()
      )
        throw new Error('Only explicit no-credential lane evidence may be collected')
    }
    await unchangedDirectory(evidence, root)
  }
  await mkdir(output, { mode: 0o700 })
  const lanes = []
  let totalBytes = 0,
    totalCases = 0,
    totalFiles = 0,
    currentLane
  const inventory = (complete) => ({
    schemaVersion: 1,
    complete,
    totalBytes,
    totalCases,
    totalFiles,
    lanes,
  })
  const lanesToCollect = [
    ...NO_CREDENTIAL_LANES,
    ...(laneDirectories.has('uncredentialed') ? ['uncredentialed'] : []),
  ]
  try {
    for (const lane of lanesToCollect) {
      currentLane = lane
      // oxlint-disable-next-line no-await-in-loop -- The second lane receives only the remaining shared capacity after the first immutable collection.
      const collected = await collectUiDiagnostics(
        join(evidence, lane, 'test-results'),
        join(output, lane),
        {
          lane,
          remainingBytes: diagnosticLimits.totalBytes - totalBytes,
          remainingCases: diagnosticLimits.cases - totalCases,
          remainingFiles: diagnosticLimits.files - totalFiles,
        },
      )
      totalBytes += collected.totalBytes ?? 0
      totalCases += collected.caseCount ?? 0
      totalFiles += collected.files.length
      lanes.push(collected)
      if (laneDirectories.has(lane)) {
        // oxlint-disable-next-line no-await-in-loop -- Confirm the same explicit lane parent remains after descriptor-bound copying.
        await unchangedDirectory(join(evidence, lane), laneDirectories.get(lane))
      }
    }
    if (root) await unchangedDirectory(evidence, root)
    const report = inventory(true)
    await writeFile(join(output, 'inventory.json'), `${JSON.stringify(report)}\n`, {
      flag: 'wx',
      mode: 0o600,
    })
    return report
  } catch (error) {
    // Completed first-lane evidence survives a later capacity/identity failure.
    await writeFile(
      join(output, 'inventory.json'),
      `${JSON.stringify({ ...inventory(false), failedLane: currentLane })}\n`,
      { flag: 'wx', mode: 0o600 },
    )
    throw error
  }
}

function caseInventory(raw, lane, workspace) {
  if (!Array.isArray(raw?.suites)) throw new Error('Missing Playwright inventory')
  const items = new Map()
  let count = 0
  function visit(suite, depth = 0) {
    if (depth > 32) throw new Error('Playwright report nesting exceeds its bound')
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests ?? []) {
        if (++count > 256) throw new Error('Playwright report exceeds its case bound')
        if (test.projectName !== lane) continue
        const file = isAbsolute(spec.file) ? relative(workspace, spec.file) : spec.file
        const local = file.replaceAll('\\', '/')
        const path = local.startsWith('tests/e2e/') ? local : `tests/e2e/${local}`
        if (
          !/^tests\/e2e\/(?:golden|extended)\/[a-z\d._-]+\.spec\.ts$/u.test(path) ||
          typeof spec.title !== 'string' ||
          !spec.title.length ||
          spec.title.length > 512 ||
          [...spec.title].some(
            (character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127,
          )
        )
          throw new Error('Invalid Playwright case identity')
        const key = JSON.stringify([path, spec.title])
        if (items.has(key)) throw new Error('Duplicate Playwright case identity')
        items.set(key, { path, title: spec.title, test })
      }
    }
    for (const child of suite.suites ?? []) visit(child, depth + 1)
  }
  for (const suite of raw.suites) visit(suite)
  return items
}

/** Authoritative verdict evaluator for no-credential Golden & Extended E2E lanes. */
export function evaluateUiReport(
  raw,
  {
    lane,
    inventory,
    workspace,
    identity = null,
    execution = 'unavailable',
    scope = 'full',
    platform = process.platform,
    architecture = process.arch,
  },
) {
  if (
    !NO_CREDENTIAL_LANES.includes(lane) ||
    !isAbsolute(workspace) ||
    !['completed', 'unavailable', 'deferred'].includes(execution) ||
    !['core', 'full'].includes(scope) ||
    (execution === 'deferred' && scope !== 'core') ||
    !['darwin-arm64', 'win32-x64', 'win32-arm64'].includes(`${platform}-${architecture}`)
  )
    throw new Error('Invalid no-credential report target')
  const issues = []
  const identityIssue = 'missing-or-invalid-ci-code-identity'
  let known = new Map(),
    observed = new Map(),
    publicIdentity = null
  try {
    known = caseInventory(inventory, lane, workspace)
    if (!known.size) throw new Error('Empty inventory')
  } catch {
    issues.push('missing-or-invalid-discovery-inventory')
  }
  if (execution === 'deferred') {
    if (raw !== null) issues.push('unexpected-evidence-for-deferred-lane')
  } else {
    try {
      observed = caseInventory(raw, lane, workspace)
      if (raw.errors?.length) issues.push('playwright-global-error')
    } catch {
      issues.push('missing-or-invalid-execution-evidence')
    }
  }
  try {
    publicIdentity = publicReportIdentity(identity)
    if (!publicIdentity) issues.push(identityIssue)
  } catch {
    issues.push(identityIssue)
  }
  if (execution === 'unavailable') issues.push('runner-or-preparation-failed')
  const cases = [...known].map(([key, item]) => {
    const result = observed.get(key)?.test
    let status = 'not-run',
      durationMs = 0,
      failureCategory = execution === 'deferred' ? 'deferred' : 'missing-result'
    const results = result?.results ?? []
    if (
      results.length === 1 &&
      ['passed', 'failed', 'timedOut', 'interrupted', 'skipped'].includes(results[0].status)
    ) {
      status = results[0].status
      if (
        status === 'passed' &&
        (result.expectedStatus !== 'passed' || result.status !== 'expected')
      )
        status = 'failed'
      const duration = results[0].duration
      if (Number.isFinite(duration) && duration >= 0 && duration <= 2 * 60 * 60_000)
        durationMs = duration
      else issues.push('invalid-case-duration')
      failureCategory = {
        passed: 'none',
        failed: 'case-failed',
        timedOut: 'case-timeout',
        interrupted: 'execution-interrupted',
        skipped: 'case-skipped',
      }[status]
    } else if (result) {
      failureCategory = 'invalid-evidence'
      issues.push('missing-result-or-retries')
    }
    const applicable = isNoCredentialCaseApplicable(lane, item.path, item.title, platform)
    if (!applicable && ['not-run', 'skipped'].includes(status)) {
      status = 'not-applicable'
      failureCategory = 'other-platform'
    }
    return {
      path: item.path,
      title: item.title,
      tier: scope === 'core' ? 'extended' : 'mandatory',
      required: scope === 'full' && applicable,
      applicable,
      status,
      durationMs,
      failureCategory,
    }
  })
  let unknown = 0
  for (const [key, item] of observed) {
    if (known.has(key)) continue
    unknown++
    const result = item.test.results?.[0]
    cases.push({
      path: null,
      title: `Unclassified case ${unknown}`,
      tier: 'mandatory',
      required: true,
      status: 'invalid-evidence',
      durationMs: 0,
      failureCategory: 'unclassified-case',
      // Unknown candidate-controlled names/output are never used in a public failure report.
      observedResult: ['passed', 'failed', 'timedOut', 'interrupted', 'skipped'].includes(
        result?.status,
      )
        ? result.status
        : 'not-run',
    })
  }
  if (unknown) issues.push('case-absent-from-discovery-inventory')
  const counts = Object.fromEntries(
    [
      'passed',
      'failed',
      'timedOut',
      'interrupted',
      'skipped',
      'not-run',
      'not-applicable',
      'invalid-evidence',
    ].map((status) => [status, cases.filter((item) => item.status === status).length]),
  )
  const uniqueIssues = [...new Set(issues)]
  const applicableCases = cases.filter((item) => item.applicable)
  const gatePassed =
    execution === 'completed' &&
    uniqueIssues.length === 0 &&
    applicableCases.length > 0 &&
    applicableCases.every((item) => item.status === 'passed')
  return {
    schemaVersion: 1,
    lane,
    gatePassed,
    identity: publicIdentity,
    platform,
    architecture,
    execution,
    scope,
    issues: uniqueIssues,
    counts,
    cases,
    diagnosticArtifact: `ui-diagnostics-${platform}-${architecture}`,
    resultGate:
      execution === 'deferred'
        ? 'Deferred to an explicit uncredentialed full E2E run; deferred cases never pass a required gate.'
        : gatePassed
          ? 'Every discovered applicable case executed once and passed with authentic evidence.'
          : 'No-credential E2E verdict failed: missing, skipped, failed, timed-out, retried, or unclassified cases block passing.',
  }
}

const markdownCell = (value) =>
  value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('|', '\\|')
    .replaceAll('`', '\\`')

export function uiReportMarkdown(report) {
  const lines = [
    `# ${report.lane === 'golden' ? 'Golden Electron' : 'Extended Electron'} E2E`,
    '',
    `Platform: ${report.platform}/${report.architecture}; execution: **${report.execution}**; scope: **${report.scope}**; gate: **${report.gatePassed ? 'PASS' : 'FAIL'}**.`,
    report.resultGate,
  ]
  lines.push(reportIdentityMarkdown(report.identity))
  if (report.issues.length) lines.push(`Evidence problems: ${report.issues.join(', ')}.`)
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
    `Failure snapshots/traces, when collection succeeded: **${report.diagnosticArtifact}**, directory \`${report.lane}/\`, retained for 14 days. Each lane inventory identifies its source; the root inventory reports shared capacity and collection failures. Only the no-credential lane may publish these diagnostics.`,
    '',
    '| Tier | Case | Required | Result | Duration (s) | Failure category |',
    '| --- | --- | --- | --- | ---: | --- |',
  )
  for (const item of report.cases)
    lines.push(
      `| ${item.tier} | ${markdownCell(item.title)} | ${item.required ? 'yes' : 'no'} | ${item.status} | ${(item.durationMs / 1000).toFixed(2)} | ${item.failureCategory} |`,
    )
  return `${lines.join('\n')}\n`
}

export async function writeUiReports({
  evidence,
  workspace,
  identityPath,
  inventoryPath,
  summary,
  lanes = [...NO_CREDENTIAL_LANES],
  execution = {},
  scope = 'full',
  platform = process.platform,
  architecture = process.arch,
  runAttempt,
  ci = false,
}) {
  if (
    typeof ci !== 'boolean' ||
    !Array.isArray(lanes) ||
    lanes.length === 0 ||
    lanes.some((lane) => !NO_CREDENTIAL_LANES.includes(lane)) ||
    (runAttempt !== undefined && (!Number.isSafeInteger(runAttempt) || runAttempt < 1))
  )
    throw new Error('Invalid report execution identity')
  let identity = null,
    inventory = null
  try {
    identity = ci
      ? await readCiReportIdentity(identityPath)
      : publicReportIdentity(await readE2EJson(identityPath, 4096))
  } catch {
    /* Fixed safe issue is projected below. */
  }
  const attempt = identity?.kind === 'ci' ? identity.runAttempt : (runAttempt ?? 1)
  if (runAttempt !== undefined && runAttempt !== attempt)
    throw new Error('Report attempt differs from native run metadata')
  const artifactName = `e2e-${platform}-${architecture}-a${attempt}`
  try {
    inventory = await readE2EJson(inventoryPath)
  } catch {
    /* Missing inventory cannot fabricate results. */
  }
  const reports = []
  for (const lane of lanes) {
    let raw = null
    try {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Read and retain each independent native lane even when the other lane failed early.
      raw = await readE2EJson(join(evidence, `${lane}.json`))
    } catch (error) {
      if (scope === 'core' && execution[lane] === 'deferred' && error.code !== 'ENOENT')
        // oxlint-disable-next-line eslint/preserve-caught-error -- Keep private evidence paths and parser data out of the safe report failure.
        throw new Error('Unexpected unreadable evidence in a deferred E2E lane')
      /* Safe failure report still includes every discovered case. */
    }
    const report = evaluateUiReport(raw, {
      lane,
      inventory,
      workspace,
      identity,
      scope,
      execution: execution[lane] ?? 'unavailable',
      platform,
      architecture,
    })
    report.diagnosticArtifact = `ui-diagnostics-${platform}-${architecture}-a${attempt}`
    reports.push(
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each lane has immutable distinct files and the shared Actions summary preserves their order.
      await writeE2EReport(report, {
        directory: evidence,
        basename: `${lane}-summary`,
        markdown: uiReportMarkdown,
        summary,
        workspace,
        artifactName,
      }),
    )
  }
  return reports
}

export async function main(argv = process.argv.slice(2), source = process.env) {
  if (argv[0] === '--reports') {
    if (
      argv.length !== 9 ||
      argv[1] !== '--evidence' ||
      argv[3] !== '--workspace' ||
      argv[5] !== '--identity' ||
      argv[7] !== '--inventory' ||
      source.GITHUB_ACTIONS !== 'true' ||
      source.PACT_CI_DIAGNOSTIC_LANE !== 'uncredentialed'
    )
      throw new Error('UI reports require the explicit no-credential CI lane')
    const selectedLanes = (source.PACT_NO_CREDENTIAL_LANES ?? 'golden,extended')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
    const reports = await writeUiReports({
      evidence: argv[2],
      workspace: argv[4],
      identityPath: argv[6],
      ci: true,
      inventoryPath: argv[8],
      lanes: selectedLanes,
      summary: source.GITHUB_STEP_SUMMARY,
      scope: source.PACT_E2E_REPORT_SCOPE ?? 'full',
      runAttempt:
        source.GITHUB_RUN_ATTEMPT === undefined ? undefined : Number(source.GITHUB_RUN_ATTEMPT),
      execution: {
        golden:
          source.PACT_GOLDEN_EXECUTION_COMPLETED === 'true'
            ? 'completed'
            : source.PACT_E2E_REPORT_SCOPE === 'core'
              ? 'deferred'
              : 'unavailable',
        extended:
          source.PACT_EXTENDED_EXECUTION_COMPLETED === 'true'
            ? 'completed'
            : source.PACT_E2E_REPORT_SCOPE === 'core'
              ? 'deferred'
              : 'unavailable',
      },
    })
    for (const report of reports)
      console.log(
        `Safe ${report.report.lane} E2E report: ${report.report.reportFiles.localDirectory}/${report.report.reportFiles.markdown}`,
      )
    if (
      source.PACT_E2E_REPORT_SCOPE === 'core' &&
      reports.some(({ report }) => report.issues.length)
    )
      throw new Error(
        'Deferred E2E reports require authentic identity and complete discovery inventory',
      )
    if (source.PACT_E2E_REPORT_SCOPE !== 'core' && reports.some(({ report }) => !report.gatePassed))
      throw new Error('Required no-credential E2E verdict failed')
    return
  }
  if (
    argv.length !== 4 ||
    !['--source', '--evidence'].includes(argv[0]) ||
    argv[2] !== '--output' ||
    source.GITHUB_ACTIONS !== 'true' ||
    source.PACT_CI_DIAGNOSTIC_LANE !== 'uncredentialed'
  )
    throw new Error('UI diagnostics require the explicit no-credential CI lane')
  const report =
    argv[0] === '--evidence'
      ? await collectNoCredentialDiagnostics(argv[1], argv[3])
      : await collectUiDiagnostics(argv[1], argv[3])
  console.log(
    JSON.stringify({
      files: report.totalFiles ?? report.files.length,
      bytes: report.totalBytes ?? 0,
    }),
  )
}

if (isScriptEntry(import.meta.url)) {
  try {
    await main()
  } catch {
    console.error('Bounded no-credential UI diagnostics could not be collected')
    process.exitCode = 1
  }
}
