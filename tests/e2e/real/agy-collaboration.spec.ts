import { expect } from '@playwright/test'
import { createHash } from 'node:crypto'
import { chmod, copyFile, lstat, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { isAbsolute, join, resolve } from 'node:path'

import {
  collaborationPlanSettlementSchema,
  collaborationTaskSchema,
  collaborationTurnAuthorizationSchema,
  type AgentRun,
  type CollaborationPlanSettlement,
  type CollaborationStage,
  type CollaborationTask,
  type CollaborationTurnAuthorization,
  type DesktopBridge,
  type NativeApprovalDetails,
  type RuntimeAgentId,
  type WorkspaceChangeSet,
  type WorkspaceFileChange,
} from '../../../packages/contracts/src/index.js'
import { workflowTurns } from '../../../packages/persistence/src/schema/index.js'
import {
  isExternalPullRequestEnvironment,
  runIsolatedKeylessProjectNode,
} from '../provider-environment.js'
import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import {
  addRealSession,
  authMarker,
  closeRealWorkspace,
  ensureRealWritableRole,
  launchRealWorkspace,
  readRealConversation,
  resolveRealModelAndEffortTarget,
  restartRealWorkspace,
  selectRealAskPermission,
  selectRealSession,
  sendRealMessage,
  type RealWorkspace,
} from '../real-harness.js'
import { test } from '../runtime-fixture.js'

function collaborationApprovalLabel(
  details: NativeApprovalDetails,
  scope: {
    directory: string
    stage: CollaborationStage | undefined
    actor: RuntimeAgentId | undefined
    secondary: RuntimeAgentId
    requestedAgent: RuntimeAgentId
    targetFile?: string
    testFile?: string
    allowCollaborateEdit?: boolean
    allowDirectRoleEdit?: boolean
    allowImplementer?: RuntimeAgentId
  },
): string | undefined {
  const targetFile = scope.targetFile ?? 'clamp.mjs'
  const testFile = scope.testFile ?? 'clamp.test.mjs'
  const allowCollaborateEdit = scope.allowCollaborateEdit === true
  const allowDirectRoleEdit = scope.allowDirectRoleEdit === true
  const allowedEditStages = allowCollaborateEdit
    ? ['implement', 'collaborate', 'repair']
    : ['implement']
  const allowedCommandStages = allowCollaborateEdit
    ? ['implement', 'code_review', 'collaborate', 'repair']
    : ['implement', 'code_review']
  const expectedImplementer =
    scope.allowImplementer ?? (scope.stage === 'collaborate' ? scope.actor : scope.secondary)

  if (
    (!allowDirectRoleEdit && scope.requestedAgent !== scope.actor) ||
    /^(?:Network (?:enabled|host):|Filesystem\b|Requested write root:)/imu.test(details.detail)
  ) {
    return undefined
  }

  if (scope.requestedAgent === 'agy') {
    if (
      (!allowDirectRoleEdit && !allowedEditStages.includes(scope.stage ?? '')) ||
      scope.requestedAgent !== expectedImplementer
    ) {
      return undefined
    }
    const match = /^Tool: (?:write_file|edit_file)\nPath: ([^\r\n]+)$/u.exec(details.detail)
    if (!match) return undefined
    const rawDisplayPath = match[1]!
    if (
      isAbsolute(rawDisplayPath) ||
      rawDisplayPath.split(/[\\/]/u).includes('..') ||
      resolve(scope.directory, rawDisplayPath) !== resolve(scope.directory, targetFile)
    ) {
      return undefined
    }
    return details.actions.some(
      (action) =>
        action.id === 'agy-allow-once' && action.kind === 'allow' && action.label === 'Allow once',
    )
      ? 'Allow once'
      : undefined
  }

  if (!allowedCommandStages.includes(scope.stage ?? '')) return undefined
  const directories = [...details.detail.matchAll(/^(?:Session|Working) directory: (.+)$/gmu)]
  if (directories.length !== 1 || resolve(directories[0]![1]!) !== resolve(scope.directory))
    return undefined
  const paths = [...details.detail.matchAll(/^File: (.+)$/gmu)].map((match) => match[1]!)
  const command = /^Command: ([\s\S]*?)\n(?:Session|Working) directory:/u.exec(details.detail)?.[1]
  const claude = scope.requestedAgent === 'claude'
  const editTitle = claude
    ? ['Claude Code wants to use Edit', 'Claude Code wants to use Write'].includes(details.title)
    : details.title === 'Codex wants to apply file changes'
  const fileEdit =
    command === undefined &&
    !details.detail.includes('Command:') &&
    paths.length === 1 &&
    resolve(scope.directory, paths[0]!) === resolve(scope.directory, targetFile) &&
    editTitle &&
    allowedEditStages.includes(scope.stage ?? '') &&
    scope.requestedAgent === expectedImplementer
  const commandTitle =
    details.title === (claude ? 'Claude Code wants to use Bash' : 'Codex wants to run a command')
  const commands = new Set([
    `node --test ${testFile}`,
    `node --test ${join(scope.directory, testFile)}`,
    `node --test "${join(scope.directory, testFile)}"`,
    `cd "${scope.directory}" && node --test ${testFile}`,
    `cd '${scope.directory}' && node --test ${testFile}`,
    `cd ${scope.directory} && node --test ${testFile}`,
    `"node" "--test" "${testFile}"`,
  ])
  const verification =
    command !== undefined && commands.has(command) && paths.length === 0 && commandTitle
  if (!fileEdit && !verification) return undefined
  const label = claude
    ? 'Allow this tool call'
    : fileEdit
      ? 'Allow these file changes'
      : 'Allow this command'
  return details.actions.some((action) => action.kind === 'allow' && action.label === label)
    ? label
    : undefined
}

const persistencePackageJsonPath = resolve(
  import.meta.dirname,
  '../../../packages/persistence/package.json',
)
const requireFromPersistence = createRequire(persistencePackageJsonPath)
const utf8FatalDecoder = new TextDecoder('utf-8', { fatal: true })

const REAL_CASE_A_TIMEOUT_MS = 1_080_000
const REAL_CASE_B_TIMEOUT_MS = 720_000
const POLL_DEADLINE_RESERVE_MS = 30_000
const STAGE_POLL_TIMEOUT_MS = 300_000
const TWO_TURN_STAGE_POLL_TIMEOUT_MS = 480_000
const MAX_TRAJECTORY_STEPS = 4096
const MAX_WORKSPACE_PAGES = 32
const MAX_APPROVALS = 8
const CORTEX_STEP_USER_INPUT = 14
const CORTEX_STEP_PLANNER_RESPONSE = 15
const CORTEX_STEP_STATUS_DONE = 3
const STRICT_UUID_DB_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.db(?:-wal|-shm)?$/iu
const ABNORMAL_ATTENTION_STATES = new Set([
  'recovering',
  'approval',
  'input',
  'running',
  'preparing',
])

const INITIAL_PORT_CODE = 'export function parsePort(value) {\n  return value\n}\n'
const IMMUTABLE_PORT_TESTS = `import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePort } from './parse-port.mjs'

test('accepts integers and whitespace-free decimal strings in 1..65535 and returns null otherwise', () => {
  assert.equal(parsePort(1), 1)
  assert.equal(parsePort(80), 80)
  assert.equal(parsePort(65535), 65535)
  assert.equal(parsePort('443'), 443)
  assert.equal(parsePort('65535'), 65535)
  assert.equal(parsePort(0), null)
  assert.equal(parsePort(-1), null)
  assert.equal(parsePort(65536), null)
  assert.equal(parsePort(3.14), null)
  assert.equal(parsePort(Number.NaN), null)
  assert.equal(parsePort('0'), null)
  assert.equal(parsePort('080'), null)
  assert.equal(parsePort('+80'), null)
  assert.equal(parsePort('65536'), null)
  assert.equal(parsePort(' 80'), null)
  assert.equal(parsePort('80 '), null)
  assert.equal(parsePort(''), null)
  assert.equal(parsePort('abc'), null)
  assert.equal(parsePort('80abc'), null)
  assert.equal(parsePort(null), null)
  assert.equal(parsePort(undefined), null)
})
`

interface ReadonlySqliteStatement {
  all(...parameters: unknown[]): unknown[]
}
interface ReadonlySqliteDatabase {
  prepare(sql: string): ReadonlySqliteStatement
  close(): void
}
type ReadonlySqliteConstructor = new (
  file: string,
  options: { readonly: true; fileMustExist: true; timeout: 0 },
) => ReadonlySqliteDatabase

type WireField =
  | { fieldNumber: number; wireType: 0; varint: bigint }
  | { fieldNumber: number; wireType: 1 }
  | { fieldNumber: number; wireType: 2; bytes: Buffer }
  | { fieldNumber: number; wireType: 5 }

interface SafeDecodedStepSummary {
  idx: number
  stepType: number
  status: number
  userInputSha256: string | null
  plannerResponseSha256: string | null
  plannerContainsToken: boolean
}

interface SafeTrajectorySummary {
  columns: string[]
  stepCount: number
  cutStepIdx: number
  steps: SafeDecodedStepSummary[]
  userSteps: SafeDecodedStepSummary[]
  plannerSteps: SafeDecodedStepSummary[]
  terminalPlannerStep: SafeDecodedStepSummary | undefined
}

interface ApprovedInteractionRecord {
  id: string
  agentId: RuntimeAgentId
  operationId: string
  label: string
}

interface PermissionEventRow {
  runId: string
  eventType: string
  payload: Record<string, unknown>
}

interface CollaborationDbFacts {
  snapshot: ReturnType<ReadonlyFixtureDatabase['conversationRepository']['read']>
  task: CollaborationTask | null
  turnAuthByRunId: Map<string, CollaborationTurnAuthorization>
  turnMetaByRunId: Map<
    string,
    {
      turnVerdict: 'accepted' | 'changes_requested' | 'needs_user' | 'incomplete' | null
      verdictConflict: boolean
      turnApplied: boolean
      hasReportBody: boolean
    }
  >
  sqlFailureKindsByRunId: Map<string, string | null>
  eventCountsByRunId: Map<string, Record<string, number>>
  runTimingAndToolsByRunId: Map<
    string,
    { firstEventAt: string | null; lastEventAt: string | null; toolNames: string[] }
  >
  planSettledEvents: Array<{ runId: string; payload: CollaborationPlanSettlement }>
  permissionEvents: PermissionEventRow[]
}

export function isRealAgyCollaborationAuthorized(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env['PACT_E2E_REAL_AGY_COLLAB'] !== '1') return false
  if (isExternalPullRequestEnvironment(env)) {
    throw new Error('Paid real Antigravity E2E cannot be authorized on external pull requests.')
  }
  return true
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isReadonlySqliteConstructor(value: unknown): value is ReadonlySqliteConstructor {
  return typeof value === 'function'
}

function openReadonlySqlite(filePath: string): ReadonlySqliteDatabase {
  const ctor: unknown = requireFromPersistence('better-sqlite3')
  if (!isReadonlySqliteConstructor(ctor)) {
    throw new Error('Owned better-sqlite3 constructor is unavailable')
  }
  return new ctor(filePath, { readonly: true, fileMustExist: true, timeout: 0 })
}

async function hasRegularNonSymlinkFile(filePath: string): Promise<boolean> {
  try {
    const info = await lstat(filePath)
    return info.isFile() && !info.isSymbolicLink()
  } catch (error) {
    if (isPlainRecord(error) && error['code'] === 'ENOENT') return false
    throw error
  }
}

function readVarintWire(buffer: Buffer, start: number): { value: bigint; nextOffset: number } {
  let result = 0n
  let shift = 0n
  for (let index = 0; index < 10; index += 1) {
    const position = start + index
    if (position >= buffer.length) {
      throw new Error('Truncated Protobuf varint in Antigravity trajectory step.')
    }
    const byte = buffer[position]!
    if (index === 9 && byte > 0x01) {
      throw new Error('Overflowing Protobuf varint in Antigravity trajectory step.')
    }
    result |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value: result, nextOffset: position + 1 }
    shift += 7n
  }
  throw new Error('Unterminated Protobuf varint in Antigravity trajectory step.')
}

function decodeWireFields(buffer: Buffer): WireField[] {
  const fields: WireField[] = []
  let offset = 0
  while (offset < buffer.length) {
    const tag = readVarintWire(buffer, offset)
    offset = tag.nextOffset
    const wireType = Number(tag.value & 0x07n)
    const fieldNumber = Number(tag.value >> 3n)
    if (fieldNumber <= 0) {
      throw new Error('Invalid Protobuf field number in Antigravity trajectory step.')
    }
    if (wireType === 0) {
      const val = readVarintWire(buffer, offset)
      offset = val.nextOffset
      fields.push({ fieldNumber, wireType: 0, varint: val.value })
    } else if (wireType === 1) {
      if (offset + 8 > buffer.length) {
        throw new Error('Truncated fixed64 field in Antigravity trajectory step.')
      }
      offset += 8
      fields.push({ fieldNumber, wireType: 1 })
    } else if (wireType === 2) {
      const lenRead = readVarintWire(buffer, offset)
      offset = lenRead.nextOffset
      const byteLength = Number(lenRead.value)
      if (
        !Number.isSafeInteger(byteLength) ||
        byteLength < 0 ||
        offset + byteLength > buffer.length
      ) {
        throw new Error('Truncated length-delimited field in Antigravity trajectory step.')
      }
      fields.push({
        fieldNumber,
        wireType: 2,
        bytes: buffer.subarray(offset, offset + byteLength),
      })
      offset += byteLength
    } else if (wireType === 5) {
      if (offset + 4 > buffer.length) {
        throw new Error('Truncated fixed32 field in Antigravity trajectory step.')
      }
      offset += 4
      fields.push({ fieldNumber, wireType: 5 })
    } else {
      throw new Error('Unsupported Protobuf wire type in Antigravity trajectory step.')
    }
  }
  return fields
}

function decodeStepTextsSafely(
  idx: number,
  rowStepType: number,
  rowStatus: number,
  payload: Buffer,
  expectedToken?: string,
): SafeDecodedStepSummary {
  const topFields = decodeWireFields(payload)
  let userText: string | undefined
  let plannerText: string | undefined

  if (rowStepType === CORTEX_STEP_USER_INPUT) {
    const userField = topFields.find(
      (field): field is Extract<WireField, { wireType: 2 }> =>
        field.wireType === 2 && field.fieldNumber === 19,
    )
    if (userField) {
      const inner = decodeWireFields(userField.bytes)
      let userResponse = ''
      const itemParts: string[] = []
      for (const field of inner) {
        if (field.wireType !== 2) continue
        if (field.fieldNumber === 2) {
          userResponse = utf8FatalDecoder.decode(field.bytes)
        } else if (field.fieldNumber === 3) {
          for (const itemField of decodeWireFields(field.bytes)) {
            if (itemField.wireType === 2 && itemField.fieldNumber === 1) {
              itemParts.push(utf8FatalDecoder.decode(itemField.bytes))
            }
          }
        }
      }
      userText = userResponse.length > 0 ? userResponse : itemParts.join('')
    }
  } else if (rowStepType === CORTEX_STEP_PLANNER_RESPONSE) {
    const plannerField = topFields.find(
      (field): field is Extract<WireField, { wireType: 2 }> =>
        field.wireType === 2 && field.fieldNumber === 20,
    )
    if (plannerField) {
      const inner = decodeWireFields(plannerField.bytes)
      let response = ''
      let modifiedResponse = ''
      for (const field of inner) {
        if (field.wireType !== 2) continue
        if (field.fieldNumber === 1) {
          response = utf8FatalDecoder.decode(field.bytes)
        } else if (field.fieldNumber === 8) {
          modifiedResponse = utf8FatalDecoder.decode(field.bytes)
        }
      }
      plannerText = modifiedResponse.length > 0 ? modifiedResponse : response
    }
  }

  return {
    idx,
    stepType: rowStepType,
    status: rowStatus,
    userInputSha256: userText !== undefined ? sha256Hex(userText) : null,
    plannerResponseSha256: plannerText !== undefined ? sha256Hex(plannerText) : null,
    plannerContainsToken: Boolean(
      expectedToken && plannerText !== undefined && plannerText.includes(expectedToken),
    ),
  }
}

async function readQuiescentTrajectoryCopy(
  fixtureDir: string,
  geminiHome: string,
  nativeSessionId: string,
  label: string,
  expectedToken?: string,
): Promise<{ trajectory: SafeTrajectorySummary; summaryStepCount: number | null }> {
  const agyRoot = join(geminiHome, 'antigravity-cli')
  const conversationsDir = join(agyRoot, 'conversations')
  const entries = (await readdir(conversationsDir)).toSorted()
  for (const entry of entries) {
    if (!STRICT_UUID_DB_RE.test(entry)) {
      throw new Error(`Unexpected Antigravity conversations artifact: ${entry}`)
    }
  }

  const sourceDbPath = join(conversationsDir, `${nativeSessionId}.db`)
  const summariesDbPath = join(agyRoot, 'conversation_summaries.db')
  const scratchDir = join(fixtureDir, 'readonly-sqlite-copies', `${label}-${Date.now()}`)
  await mkdir(scratchDir, { recursive: true, mode: 0o700 })
  await chmod(scratchDir, 0o700)
  const copyDbPath = join(scratchDir, 'trajectory.db')
  const copySummaryPath = join(scratchDir, 'conversation_summaries.db')
  try {
    await copyFile(sourceDbPath, copyDbPath)
    for (const suffix of ['-wal', '-shm']) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Copy optional SQLite sidecars sequentially before opening read-only.
      if (await hasRegularNonSymlinkFile(`${sourceDbPath}${suffix}`)) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded SQLite sidecar copy.
        await copyFile(`${sourceDbPath}${suffix}`, `${copyDbPath}${suffix}`)
      }
    }
    let trajectory: SafeTrajectorySummary
    const trajDb = openReadonlySqlite(copyDbPath)
    try {
      const columns = trajDb
        .prepare('PRAGMA table_info("steps")')
        .all()
        .filter(isPlainRecord)
        .map((row) => (typeof row['name'] === 'string' ? row['name'] : ''))
      const steps = trajDb
        .prepare(
          `SELECT idx, step_type, status, step_payload FROM "steps" ORDER BY idx ASC LIMIT ${MAX_TRAJECTORY_STEPS}`,
        )
        .all()
        .filter(isPlainRecord)
        .map((row) => {
          const idx = Number(row['idx'] ?? -1)
          const stepType = Number(row['step_type'] ?? -1)
          const status = Number(row['status'] ?? -1)
          const rawPayload = Buffer.isBuffer(row['step_payload'])
            ? row['step_payload']
            : Buffer.alloc(0)
          return decodeStepTextsSafely(idx, stepType, status, rawPayload, expectedToken)
        })
      const userSteps = steps.filter((step) => step.stepType === CORTEX_STEP_USER_INPUT)
      const plannerSteps = steps.filter((step) => step.stepType === CORTEX_STEP_PLANNER_RESPONSE)
      trajectory = {
        columns,
        stepCount: steps.length,
        cutStepIdx: steps.at(-1)?.idx ?? -1,
        steps,
        userSteps,
        plannerSteps,
        terminalPlannerStep: plannerSteps.at(-1),
      }
    } finally {
      trajDb.close()
    }

    let summaryStepCount: number | null = null
    if (await hasRegularNonSymlinkFile(summariesDbPath)) {
      await copyFile(summariesDbPath, copySummaryPath)
      for (const suffix of ['-wal', '-shm']) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Copy optional SQLite sidecars sequentially before opening read-only.
        if (await hasRegularNonSymlinkFile(`${summariesDbPath}${suffix}`)) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- Bounded SQLite sidecar copy.
          await copyFile(`${summariesDbPath}${suffix}`, `${copySummaryPath}${suffix}`)
        }
      }
      const summaryDb = openReadonlySqlite(copySummaryPath)
      try {
        const row = summaryDb
          .prepare('SELECT step_count FROM "conversation_summaries" WHERE "conversation_id" = ?')
          .all(nativeSessionId)
          .find(isPlainRecord)
        summaryStepCount = row && typeof row['step_count'] === 'number' ? row['step_count'] : null
      } finally {
        summaryDb.close()
      }
    }
    return { trajectory, summaryStepCount }
  } finally {
    await rm(scratchDir, { recursive: true, force: true })
  }
}

async function waitForSynchronizedQuiescentTrajectoryCopy(
  fixtureDir: string,
  geminiHome: string,
  nativeSessionId: string,
  label: string,
  timeoutMs = 15_000,
  expectedToken?: string,
): Promise<Awaited<ReturnType<typeof readQuiescentTrajectoryCopy>>> {
  let latest: Awaited<ReturnType<typeof readQuiescentTrajectoryCopy>> | undefined
  await expect
    .poll(
      async () => {
        latest = await readQuiescentTrajectoryCopy(
          fixtureDir,
          geminiHome,
          nativeSessionId,
          label,
          expectedToken,
        )
        return (
          latest.trajectory.terminalPlannerStep?.status === CORTEX_STEP_STATUS_DONE &&
          latest.summaryStepCount === latest.trajectory.stepCount
        )
      },
      { timeout: timeoutMs, intervals: [250, 500, 1000] },
    )
    .toBe(true)
  if (!latest) {
    throw new Error(`Trajectory snapshot was not captured for ${label}`)
  }
  return latest
}

async function runKeylessPortVerification(
  fixtureDir: string,
  projectDirectory: string,
  options: { verifyFallback?: boolean } = {},
): Promise<{ passed: boolean; assertionFailure: boolean }> {
  const configuredEnvDir = process.env['PACT_E2E_ENV_DIR'] ?? resolve(import.meta.dirname, '../env')
  const forbiddenPaths = [fixtureDir, configuredEnvDir]

  const baseTest = await runIsolatedKeylessProjectNode({
    projectDirectory,
    entry: { kind: 'test', file: 'parse-port.test.mjs' },
    forbiddenPaths,
    timeoutMs: 10_000,
  })
  if (baseTest.code !== 0) {
    const assertionFailure =
      baseTest.code === 1 &&
      !/SyntaxError|ERR_MODULE_NOT_FOUND/u.test(baseTest.combined) &&
      /AssertionError|ERR_ASSERTION|not strictly equal/iu.test(baseTest.combined)
    return { passed: false, assertionFailure }
  }

  if (options.verifyFallback) {
    const fallbackCheck = await runIsolatedKeylessProjectNode({
      projectDirectory,
      entry: {
        kind: 'eval',
        code: [
          "import assert from 'node:assert/strict';",
          "import { parsePort } from './parse-port.mjs';",
          "assert.equal(parsePort('bad', 8443), 8443);",
          'assert.equal(parsePort(0, 8080), 8080);',
          'assert.equal(parsePort(65536, 3000), 3000);',
          "assert.equal(parsePort('080', 9000), 9000);",
          "assert.equal(parsePort(null, 'none'), 'none');",
          "assert.equal(parsePort('443', 8443), 443);",
          'assert.equal(parsePort(80, 8443), 80);',
          "assert.equal(parsePort('bad'), null);",
          "assert.equal(parsePort('bad', undefined), null);",
        ].join(' '),
      },
      forbiddenPaths,
      timeoutMs: 10_000,
    })
    return { passed: fallbackCheck.code === 0, assertionFailure: false }
  }

  return { passed: true, assertionFailure: false }
}

function readCollaborationDbFacts(ctx: RealWorkspace): CollaborationDbFacts {
  const db = ReadonlyFixtureDatabase.open(ctx.fixture)
  try {
    const snapshot = db.conversationRepository.read(ctx.sessionId)
    const taskRow = db.drizzle.query.collaborationTasks
      .findFirst({
        where: (table, { eq }) => eq(table.sessionId, ctx.sessionId),
      })
      .sync()
    const task = taskRow ? collaborationTaskSchema.parse(JSON.parse(taskRow.stateJson)) : null

    const turnAuthByRunId = new Map<string, CollaborationTurnAuthorization>()
    const turnMetaByRunId = new Map<
      string,
      {
        turnVerdict: 'accepted' | 'changes_requested' | 'needs_user' | 'incomplete' | null
        verdictConflict: boolean
        turnApplied: boolean
        hasReportBody: boolean
      }
    >()
    const runIdSet = new Set(snapshot.runs.map((run) => run.id))
    if (runIdSet.size > 0) {
      const turnRows = db.drizzle
        .select({
          runId: workflowTurns.runId,
          authorizationJson: workflowTurns.authorizationJson,
          verdict: workflowTurns.verdict,
          verdictConflict: workflowTurns.verdictConflict,
          applied: workflowTurns.applied,
          reportBodyId: workflowTurns.reportBodyId,
        })
        .from(workflowTurns)
        .all()
      for (const row of turnRows) {
        if (!runIdSet.has(row.runId)) continue
        turnAuthByRunId.set(
          row.runId,
          collaborationTurnAuthorizationSchema.parse(JSON.parse(row.authorizationJson)),
        )
        turnMetaByRunId.set(row.runId, {
          turnVerdict: row.verdict ?? null,
          verdictConflict: row.verdictConflict,
          turnApplied: row.applied,
          hasReportBody: Boolean(row.reportBodyId),
        })
      }
    }

    const sqlFailureKindsByRunId = new Map<string, string | null>()
    const runRows = db.drizzle.query.agentRuns
      .findMany({
        columns: { id: true, failureKind: true },
        where: (table, { eq }) => eq(table.sessionId, ctx.sessionId),
      })
      .sync()
    for (const row of runRows) {
      sqlFailureKindsByRunId.set(row.id, row.failureKind ?? null)
    }

    const journalRows = db.drizzle.query.agentEventJournal
      .findMany({
        columns: { runId: true, eventType: true, payload: true, createdAt: true },
        where: (table, { eq }) => eq(table.sessionId, ctx.sessionId),
        orderBy: (table, { asc }) => [asc(table.sequence)],
      })
      .sync()

    const eventCountsByRunId = new Map<string, Record<string, number>>()
    const runTimingAndToolsByRunId = new Map<
      string,
      { firstEventAt: string | null; lastEventAt: string | null; toolNames: string[] }
    >()
    const planSettledEvents: Array<{ runId: string; payload: CollaborationPlanSettlement }> = []
    const permissionEvents: PermissionEventRow[] = []
    for (const row of journalRows) {
      let counts = eventCountsByRunId.get(row.runId)
      if (!counts) {
        counts = {}
        eventCountsByRunId.set(row.runId, counts)
      }
      if (row.eventType !== '__proto__') {
        const prev = Object.hasOwn(counts, row.eventType) ? (counts[row.eventType] ?? 0) : 0
        counts[row.eventType] = prev + 1
      }
      let timing = runTimingAndToolsByRunId.get(row.runId)
      if (!timing) {
        timing = {
          firstEventAt: row.createdAt,
          lastEventAt: row.createdAt,
          toolNames: [],
        }
        runTimingAndToolsByRunId.set(row.runId, timing)
      } else {
        timing.lastEventAt = row.createdAt
      }
      if (row.eventType === 'tool.started' && timing.toolNames.length < 16) {
        try {
          const parsed: unknown = JSON.parse(row.payload)
          if (isPlainRecord(parsed) && typeof parsed['toolName'] === 'string') {
            timing.toolNames.push(parsed['toolName'].slice(0, 80))
          }
        } catch {
          // Ignore malformed event payloads in diagnostic telemetry.
        }
      }
      if (row.eventType === 'workflow.plan_settled') {
        const parsed: unknown = JSON.parse(row.payload)
        planSettledEvents.push({
          runId: row.runId,
          payload: collaborationPlanSettlementSchema.parse(parsed),
        })
      } else if (
        row.eventType === 'native.permission_requested' ||
        row.eventType === 'native.permission_decided'
      ) {
        const parsed: unknown = JSON.parse(row.payload)
        if (isPlainRecord(parsed)) {
          permissionEvents.push({
            runId: row.runId,
            eventType: row.eventType,
            payload: parsed,
          })
        }
      }
    }

    return {
      snapshot,
      task,
      turnAuthByRunId,
      turnMetaByRunId,
      sqlFailureKindsByRunId,
      eventCountsByRunId,
      runTimingAndToolsByRunId,
      planSettledEvents,
      permissionEvents,
    }
  } finally {
    db.close()
  }
}

async function readCollaborationView(ctx: RealWorkspace) {
  return ctx.page.evaluate(async (sessionId) => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    const result = await bridge.getConversation({ scope: 'collaboration', sessionId })
    if (!result.ok || result.value.scope !== 'collaboration') {
      throw new Error('Workflow view unavailable')
    }
    return result.value.view
  }, ctx.sessionId)
}

async function readPendingInteractionSummaries(ctx: RealWorkspace) {
  return ctx.page.evaluate(async (sessionId) => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    const page = await bridge.getConversation({ scope: 'messages', sessionId })
    if (!page.ok || page.value.scope !== 'messages') {
      return []
    }
    return (page.value.header.pendingNativeInteractions ?? []).map((entry) => ({
      agent: entry.agentId,
      kind: entry.request.kind,
    }))
  }, ctx.sessionId)
}

async function readWorkflowFailure(
  ctx: RealWorkspace,
  phase: string,
  cause?: unknown,
): Promise<Error> {
  const [facts, currentView, pendingInteractions] = await Promise.all([
    Promise.resolve(readCollaborationDbFacts(ctx)),
    readCollaborationView(ctx),
    readPendingInteractionSummaries(ctx),
  ])
  return new Error(
    ctx.fixture.redactDiagnostic(
      JSON.stringify({
        phase,
        task: currentView.task
          ? {
              status: currentView.task.status,
              stage: currentView.task.stage,
              notice: currentView.task.notice,
              verdict: currentView.task.review?.verdict,
              pauseReason: currentView.task.pauseReason,
              discussionRounds: currentView.task.discussionRounds,
              reviewCycles: currentView.task.reviewCycles,
              repairAttempts: currentView.task.repairAttempts,
              hasDecision: Boolean(currentView.task.inputProcessing?.decision),
            }
          : null,
        pendingInteractions,
        runs: facts.snapshot.runs.map((run) => {
          const turnMeta = facts.turnMetaByRunId.get(run.id)
          const timing = facts.runTimingAndToolsByRunId.get(run.id)
          return {
            agent: run.agentId,
            stage: run.collaboration?.stage,
            status: run.status,
            dispatchPhase: run.dispatchPhase,
            nativeOutcome: run.nativeOutcome,
            effects: run.nativeEffectsState,
            failureKind: run.failureKind,
            startedAt: run.createdAt,
            firstEventAt: timing?.firstEventAt ?? null,
            lastEventAt: timing?.lastEventAt ?? null,
            toolNames: timing?.toolNames ?? [],
            turnVerdict: turnMeta?.turnVerdict ?? null,
            verdictConflict: turnMeta?.verdictConflict ?? false,
            turnApplied: turnMeta?.turnApplied ?? false,
            hasReportBody: turnMeta?.hasReportBody ?? false,
            eventCounts: facts.eventCountsByRunId.get(run.id) ?? {},
            failureMessage: run.failureMessage
              ? ctx.fixture.redactDiagnostic(run.failureMessage).slice(0, 600)
              : undefined,
          }
        }),
      }),
    ),
    cause !== undefined ? { cause } : undefined,
  )
}

async function pollStageUntil(
  ctx: RealWorkspace,
  phase: string,
  deadlineAt: number,
  intervals: number[],
  check: (current: Awaited<ReturnType<typeof readCollaborationView>>) => Promise<boolean> | boolean,
  stageTimeoutMs = STAGE_POLL_TIMEOUT_MS,
): Promise<void> {
  let terminalFailure: Error | undefined
  try {
    await expect
      .poll(
        async () => {
          const current = await readCollaborationView(ctx)
          if (current.task?.status === 'failed' || current.task?.status === 'questions') {
            terminalFailure = await readWorkflowFailure(ctx, phase)
            return 'failed' as const
          }
          try {
            return (await check(current)) ? ('done' as const) : ('pending' as const)
          } catch (error) {
            terminalFailure = error instanceof Error ? error : new Error(String(error))
            return 'failed' as const
          }
        },
        {
          timeout: Math.min(stageTimeoutMs, Math.max(5_000, deadlineAt - Date.now())),
          intervals,
        },
      )
      .not.toBe('pending')
  } catch (error) {
    throw await readWorkflowFailure(ctx, `${phase} (stage poll timeout)`, error)
  }
  if (terminalFailure) {
    throw terminalFailure
  }
}

async function assertHealthyCheckpoint(ctx: RealWorkspace): Promise<void> {
  const state = await ctx.page.evaluate(async (sessionId) => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    const [collab, messages, attention] = await Promise.all([
      bridge.getConversation({ scope: 'collaboration', sessionId }),
      bridge.getConversation({ scope: 'messages', sessionId }),
      bridge.readNativeAttention({}),
    ])
    return { collab, messages, attention }
  }, ctx.sessionId)

  expect(state.collab.ok).toBe(true)
  if (!state.collab.ok || state.collab.value.scope !== 'collaboration') {
    throw new Error('Collaboration view unavailable at checkpoint')
  }
  expect(state.collab.value.view.planSync).toBeUndefined()
  expect(state.collab.value.view.task?.status).not.toBe('failed')

  expect(state.messages.ok).toBe(true)
  if (!state.messages.ok || state.messages.value.scope !== 'messages') {
    throw new Error('Messages view unavailable at checkpoint')
  }
  expect(state.messages.value.header.pendingNativeInteractions ?? []).toEqual([])
  await expect(ctx.page.getByRole('combobox', { name: 'Message' })).toBeEnabled()

  expect(state.attention.ok).toBe(true)
  if (!state.attention.ok) {
    throw new Error('Native attention read failed at checkpoint')
  }
  const badRows = state.attention.value.sessions.filter(
    (row) => row.sessionId === ctx.sessionId && ABNORMAL_ATTENTION_STATES.has(row.state),
  )
  expect(badRows).toEqual([])
}

async function readAllWorkspaceChangesForRun(
  ctx: RealWorkspace,
  run: AgentRun,
): Promise<{
  hasChangeSet: boolean
  changeSet: WorkspaceChangeSet | null
  files: WorkspaceFileChange[]
}> {
  if (!run.workspaceChanges) {
    const absentResult = await ctx.page.evaluate(async (runId) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      return bridge.readWorkspaceChanges({ changeSetId: runId })
    }, run.id)
    expect(absentResult.ok).toBe(false)
    await expect(
      ctx.page.locator(`[data-pact-workspace-changes=${JSON.stringify(run.id)}]`),
    ).toHaveCount(0)
    return { hasChangeSet: false, changeSet: null, files: [] }
  }

  const collected: WorkspaceFileChange[] = []
  let afterPath: string | undefined
  let latestChangeSet: WorkspaceChangeSet | null = null
  for (let pageIndex = 0; pageIndex < MAX_WORKSPACE_PAGES; pageIndex += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Paginate bounded workspace changes sequentially via afterPath cursor.
    const result = await ctx.page.evaluate(
      async ({ changeSetId, cursor }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        return bridge.readWorkspaceChanges({
          changeSetId,
          ...(cursor !== undefined ? { afterPath: cursor } : {}),
        })
      },
      { changeSetId: run.workspaceChanges.id, cursor: afterPath },
    )
    if (!result.ok) {
      throw new Error(`Failed reading workspace changeSet ${run.workspaceChanges.id}`)
    }
    latestChangeSet = result.value.changeSet
    collected.push(...result.value.files)
    if (result.value.nextPath === null) break
    afterPath = result.value.nextPath
  }
  if (run.agentId === 'codex') {
    expect(['ready', 'mixed']).toContain(latestChangeSet?.state)
  } else {
    expect(latestChangeSet?.state).toBe('ready')
  }
  return { hasChangeSet: true, changeSet: latestChangeSet, files: collected }
}

async function approvePendingStageRequest(
  ctx: RealWorkspace,
  currentTask: CollaborationTask | null | undefined,
  implementer: RuntimeAgentId,
  approved: Map<string, ApprovedInteractionRecord>,
  options?: { allowCollaborateEdit?: boolean; allowDirectRoleEdit?: boolean },
): Promise<void> {
  const requests = await ctx.page.evaluate(async (sessionId) => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    const page = await bridge.getConversation({ scope: 'messages', sessionId })
    if (!page.ok || page.value.scope !== 'messages') {
      throw new Error('Native approval state unavailable')
    }
    const pending = page.value.header.pendingNativeInteractions ?? []
    if (pending.length > 8) {
      throw new Error('Native approvals exceed the bounded interaction limit')
    }
    return Promise.all(
      pending.map(async ({ agentId, request }) => {
        if (!request.operationId) {
          throw new Error('Native approval has no owned operation identity')
        }
        const details = await bridge.readNativeInput({
          operationId: request.operationId,
          requestId: request.id,
        })
        return {
          agentId,
          id: request.id,
          operationId: request.operationId,
          details: details.ok ? details.value : undefined,
        }
      }),
    )
  }, ctx.sessionId)

  for (const request of requests) {
    if (!request.details || approved.has(request.id)) continue
    if (request.details.kind !== 'approval' || approved.size >= MAX_APPROVALS) {
      throw new Error('Unexpected native input or exceeded approval bound; fail closed')
    }
    const label = collaborationApprovalLabel(request.details, {
      directory: ctx.projectDirectory,
      stage: currentTask?.stage,
      actor: currentTask?.actor,
      secondary: implementer,
      requestedAgent: request.agentId,
      targetFile: 'parse-port.mjs',
      testFile: 'parse-port.test.mjs',
      allowCollaborateEdit: options?.allowCollaborateEdit === true,
      allowDirectRoleEdit: options?.allowDirectRoleEdit === true,
      allowImplementer: implementer,
    })
    if (!label) {
      throw new Error(
        ctx.fixture.redactDiagnostic(
          `Native approval rejected as out-of-scope: agent=${request.agentId}, stage=${currentTask?.stage ?? 'none'}, detail=${request.details.detail}`,
        ),
      )
    }
    approved.set(request.id, {
      id: request.id,
      agentId: request.agentId,
      operationId: request.operationId,
      label,
    })
    // oxlint-disable-next-line eslint/no-await-in-loop -- Inspect and click one live permission card sequentially.
    await ctx.page
      .locator(`[data-pact-native-permission=${JSON.stringify(request.id)}]`)
      .getByRole('button', { name: label, exact: true })
      .click()
  }
}

async function driveImplementAndCodeReviewToAcceptance(
  ctx: RealWorkspace,
  options: {
    implementer: RuntimeAgentId
    codeReviewer: RuntimeAgentId
    deadlineAt: number
    approved: Map<string, ApprovedInteractionRecord>
    verifyFallback: boolean
    testSha256: string
  },
): Promise<void> {
  const implementButton = ctx.page.getByRole('button', {
    name: 'Implement plan',
    exact: true,
  })
  await expect(implementButton).toBeEnabled()
  await implementButton.click()

  await pollStageUntil(
    ctx,
    'implementation',
    options.deadlineAt,
    [250, 500, 1000],
    async (current) => {
      await approvePendingStageRequest(ctx, current.task, options.implementer, options.approved)
      return current.task?.stage === 'implement' && current.task.status === 'waiting'
    },
  )

  expect(sha256Hex(await readFile(join(ctx.projectDirectory, 'parse-port.test.mjs'), 'utf8'))).toBe(
    options.testSha256,
  )
  const verifiedAfterImplement = await runKeylessPortVerification(
    ctx.fixture.directory,
    ctx.projectDirectory,
    { verifyFallback: options.verifyFallback },
  )
  expect(verifiedAfterImplement.passed).toBe(true)

  const reviewButton = ctx.page.getByRole('button', {
    name: 'Review code · Chief Advisor',
    exact: true,
  })
  await expect(reviewButton).toBeEnabled()
  await reviewButton.click()

  await pollStageUntil(
    ctx,
    'code review',
    options.deadlineAt,
    [250, 500, 1000],
    async (current) => {
      await approvePendingStageRequest(ctx, current.task, options.implementer, options.approved)
      return (
        current.task?.stage === 'code_review' &&
        (current.task.status === 'waiting' || current.task.status === 'complete')
      )
    },
  )

  for (let repairCycle = 0; repairCycle < 3; repairCycle += 1) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- Inspect review state sequentially across bounded repair cycles.
    const afterReview = await readCollaborationView(ctx)
    if (
      afterReview.task?.review?.verdict !== 'changes_requested' ||
      !afterReview.availableActions.includes('fix')
    ) {
      break
    }
    const preFixRunId = afterReview.task.runId
    const fixButton = ctx.page.getByRole('button', {
      name: 'Fix issues',
      exact: true,
    })
    // oxlint-disable-next-line eslint/no-await-in-loop -- Ensure Fix issues action is enabled sequentially per cycle.
    await expect(fixButton).toBeEnabled()
    // oxlint-disable-next-line eslint/no-await-in-loop -- Trigger Fix issues sequentially per cycle.
    await fixButton.click()
    // oxlint-disable-next-line eslint/no-await-in-loop -- Poll sequential Fix issues turn until settled.
    await pollStageUntil(ctx, 'repair', options.deadlineAt, [250, 500, 1000], async (current) => {
      await approvePendingStageRequest(ctx, current.task, options.implementer, options.approved, {
        allowCollaborateEdit: true,
      })
      return (
        current.task?.runId !== preFixRunId &&
        (current.task?.stage === 'collaborate' || current.task?.stage === 'repair') &&
        current.task.status === 'waiting'
      )
    })

    // oxlint-disable-next-line eslint/no-await-in-loop -- Read immutable test file sequentially after each repair cycle.
    const repairedTestSource = await readFile(
      join(ctx.projectDirectory, 'parse-port.test.mjs'),
      'utf8',
    )
    expect(sha256Hex(repairedTestSource)).toBe(options.testSha256)
    // oxlint-disable-next-line eslint/no-await-in-loop -- Verify repaired code externally before sequential re-review.
    const verifiedAfterRepair = await runKeylessPortVerification(
      ctx.fixture.directory,
      ctx.projectDirectory,
      { verifyFallback: options.verifyFallback },
    )
    expect(verifiedAfterRepair.passed).toBe(true)

    const reReviewButton = ctx.page.getByRole('button', {
      name: 'Review code · Chief Advisor',
      exact: true,
    })
    // oxlint-disable-next-line eslint/no-await-in-loop -- Ensure Review code action is enabled sequentially after repair.
    await expect(reReviewButton).toBeEnabled()
    // oxlint-disable-next-line eslint/no-await-in-loop -- Trigger re-review sequentially after repair verification.
    await reReviewButton.click()
    // oxlint-disable-next-line eslint/no-await-in-loop -- Poll sequential re-review turn until settled.
    await pollStageUntil(
      ctx,
      'code re-review',
      options.deadlineAt,
      [250, 500, 1000],
      async (current) => {
        await approvePendingStageRequest(ctx, current.task, options.implementer, options.approved)
        return (
          current.task?.stage === 'code_review' &&
          (current.task.status === 'waiting' || current.task.status === 'complete')
        )
      },
    )
  }

  const finalView = await readCollaborationView(ctx)
  expect(finalView.task?.review).toMatchObject({
    actor: options.codeReviewer,
    stage: 'code_review',
    verdict: 'accepted',
  })
}

function assertAllRunsHealthy(facts: CollaborationDbFacts): void {
  for (const run of facts.snapshot.runs) {
    expect({
      status: run.status,
      nativeOutcome: run.nativeOutcome,
      dispatchPhase: run.dispatchPhase,
      nativeEffectsState: run.nativeEffectsState,
      failureKindPresent: run.failureKind !== undefined,
      sqlFailureKind: facts.sqlFailureKindsByRunId.get(run.id) ?? null,
    }).toEqual({
      status: 'completed',
      nativeOutcome: 'completed',
      dispatchPhase: 'ended',
      nativeEffectsState: 'settled',
      failureKindPresent: false,
      sqlFailureKind: null,
    })
  }
}

function assertRunsHealthyAndNoClaude(facts: CollaborationDbFacts): void {
  expect(facts.snapshot.runs.some((run) => run.agentId === 'claude')).toBe(false)
  assertAllRunsHealthy(facts)
}

function assertAgyPermissionAuditPairs(
  permissionEvents: PermissionEventRow[],
  expectedRunIds: Set<string>,
  minCount: number,
): void {
  const requested = new Map<string, { runId: string; permissionId: string }>()
  const decided = new Map<
    string,
    {
      runId: string
      source: unknown
      decision: unknown
      actionId: unknown
      actionKind: unknown
    }
  >()

  for (const event of permissionEvents) {
    if (event.payload['agentId'] !== 'agy') continue
    if (
      event.eventType === 'native.permission_requested' &&
      Array.isArray(event.payload['requests'])
    ) {
      for (const req of event.payload['requests']) {
        if (!isPlainRecord(req) || typeof req['id'] !== 'string') continue
        requested.set(`${event.runId}:${req['id']}`, {
          runId: event.runId,
          permissionId: req['id'],
        })
      }
    } else if (
      event.eventType === 'native.permission_decided' &&
      isPlainRecord(event.payload['decision'])
    ) {
      const dec = event.payload['decision']
      const permissionId = dec['permissionId']
      if (typeof permissionId !== 'string') continue
      decided.set(`${event.runId}:${permissionId}`, {
        runId: event.runId,
        source: dec['source'],
        decision: dec['decision'],
        actionId: dec['actionId'],
        actionKind: dec['actionKind'],
      })
    }
  }

  expect(requested.size).toBeGreaterThanOrEqual(minCount)
  for (const [key, req] of requested) {
    expect(expectedRunIds.has(req.runId)).toBe(true)
    const match = decided.get(key)
    expect(match).toEqual({
      runId: req.runId,
      source: 'user',
      decision: 'accept',
      actionId: 'agy-allow-once',
      actionKind: 'allow',
    })
  }
}

async function safelyCloseWorkspace(
  ctx: RealWorkspace,
  cleanupFallbackMessage: string,
): Promise<void> {
  await closeRealWorkspace(ctx).catch((error) => {
    throw new Error(
      ctx.fixture.redactDiagnostic(error instanceof Error ? error.message : cleanupFallbackMessage),
      { cause: error },
    )
  })
}

async function configureRealPairSettingsAndPermissions(
  ctx: RealWorkspace,
  pair: readonly [RuntimeAgentId, RuntimeAgentId],
  options: { leadReadOnly?: boolean } = {},
): Promise<void> {
  const state = await ctx.page.evaluate(async (sessionId) => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    return bridge.getSessionSettings(sessionId)
  }, ctx.sessionId)
  if (!state.ok) throw new Error('Actual Session settings are unavailable')

  const models = ctx.fixture.readConfigurationModels()
  const targets = pair.map((agentId) => {
    const catalog = state.value.modelCatalogs[agentId]
    if (!catalog) throw new Error(`Missing model catalog for ${agentId}`)
    const currentAgent =
      state.value.session.settings.lead.agentId === agentId
        ? state.value.session.settings.lead
        : (state.value.session.settings.roles.find((role) => role.agentId === agentId) ??
          state.value.session.settings.lead)
    const configuredModel =
      agentId === 'claude'
        ? models.claude
        : agentId === 'codex'
          ? models.codex
          : (models.agy ?? null)
    const { model, effort } = resolveRealModelAndEffortTarget(
      agentId,
      catalog,
      configuredModel,
      currentAgent.model,
    )
    return { agentId, modelId: model.id, effort }
  })

  await ctx.page.getByRole('button', { name: 'Session settings', exact: true }).click()
  const panel = ctx.page.getByRole('region', { name: 'Session settings', exact: true })
  await expect(panel).toBeVisible()
  const saveButton = panel.getByRole('button', { name: 'Save changes', exact: true })
  await expect(saveButton).toBeVisible({ timeout: 15_000 })

  const leadModelSelect = panel.getByRole('combobox', { name: 'Lead Agent Model', exact: true })
  await expect(leadModelSelect).toBeEnabled({ timeout: 15_000 })
  await leadModelSelect.selectOption(targets[0]!.modelId)
  const leadEffortSelect = panel.getByRole('combobox', { name: 'Lead Agent Effort', exact: true })
  if (targets[0]!.effort !== null) {
    await expect(leadEffortSelect).toBeEnabled({ timeout: 15_000 })
    await leadEffortSelect.selectOption(targets[0]!.effort)
  } else if (await leadEffortSelect.isEnabled()) {
    await leadEffortSelect.selectOption('')
  }

  await panel
    .getByRole('list', { name: 'Configured roles', exact: true })
    .locator('li')
    .filter({ hasText: '@advisor' })
    .getByRole('button', { name: 'Edit', exact: true })
    .click()
  const editAdvisorRegion = ctx.page.getByRole('region', { name: 'Edit @advisor', exact: true })
  const roleModelSelect = editAdvisorRegion.getByRole('combobox', {
    name: 'Role Model',
    exact: true,
  })
  await expect(roleModelSelect).toBeEnabled({ timeout: 15_000 })
  await roleModelSelect.selectOption(targets[1]!.modelId)
  const roleEffortSelect = editAdvisorRegion.getByRole('combobox', {
    name: 'Role Effort',
    exact: true,
  })
  if (targets[1]!.effort !== null) {
    await expect(roleEffortSelect).toBeEnabled({ timeout: 15_000 })
    await roleEffortSelect.selectOption(targets[1]!.effort)
  } else if (await roleEffortSelect.isEnabled()) {
    await roleEffortSelect.selectOption('')
  }
  await editAdvisorRegion.getByRole('button', { name: 'Save role', exact: true }).click()
  await expect(panel).toBeVisible()

  if (options.leadReadOnly) {
    const accessGroup = panel.getByRole('group', { name: 'Access level', exact: true })
    await accessGroup.getByRole('button', { name: 'Read-only', exact: true }).click()
    await expect(panel.locator('[data-pact-lead-readonly-hint]')).toBeVisible()
  }

  if (await saveButton.isEnabled()) {
    await saveButton.click()
    await expect(saveButton).toBeDisabled({ timeout: 15_000 })
  }
  await panel.getByRole('button', { name: 'Close Session settings', exact: true }).click()
  await expect(panel).toBeHidden()

  if (!options.leadReadOnly) {
    await selectRealAskPermission(ctx, pair[0])
  }
}

test(
  'opt-in real Primary agy authors multi-round Brain Plans v1 and v2 while Secondary codex reviews plans, implements after cold restart, and agy reviews code',
  { tag: ['@real', '@real-extended'] },
  async ({ browserName: _browserName }, testInfo) => {
    if (!isRealAgyCollaborationAuthorized(process.env)) {
      test.skip(
        true,
        'Opt-in paid real Antigravity collaboration E2E requires PACT_E2E_REAL_AGY_COLLAB=1.',
      )
      return
    }
    test.setTimeout(REAL_CASE_A_TIMEOUT_MS)
    expect(testInfo.project.name).toBe('real')
    expect(testInfo.project.use.trace).toBe('off')
    expect(testInfo.project.use.screenshot).toBe('off')
    expect(testInfo.project.use.video).toBe('off')

    const deadlineAt = Date.now() + REAL_CASE_A_TIMEOUT_MS - POLL_DEADLINE_RESERVE_MS
    const ctx = await launchRealWorkspace('real-agy-codex-case-a', {
      activePair: ['agy', 'codex'],
      strictInitialReadiness: true,
    })
    const testSha256 = sha256Hex(IMMUTABLE_PORT_TESTS)
    const approved = new Map<string, ApprovedInteractionRecord>()

    try {
      await writeFile(join(ctx.projectDirectory, 'parse-port.mjs'), INITIAL_PORT_CODE)
      await writeFile(join(ctx.projectDirectory, 'parse-port.test.mjs'), IMMUTABLE_PORT_TESTS)
      const red = await runKeylessPortVerification(ctx.fixture.directory, ctx.projectDirectory)
      expect(red).toEqual({ passed: false, assertionFailure: true })

      await configureRealPairSettingsAndPermissions(ctx, ['agy', 'codex'])

      // Plan v1 by Agy + Plan Review v1 by Codex
      await sendRealMessage(
        ctx,
        [
          '/plan Implement parsePort(value) in only parse-port.mjs.',
          'Exact specification: return integer value if Number.isInteger(value) && value >= 1 && value <= 65535;',
          'or if typeof value === "string" && /^[1-9]\\d{0,4}$/.test(value) and Number(value) <= 65535, return Number(value);',
          'for every other input (0, negatives, floats, leading zeros like "080", "+80", whitespace, empty strings, non-digits, objects, null, undefined) return null.',
          'The file parse-port.test.mjs is immutable acceptance evidence and must never be modified.',
          'During implementation, Antigravity edits only parse-port.mjs using edit_file or write_file without running shell or terminal commands, and Pact runs node --test parse-port.test.mjs externally outside agent turns; therefore plan_review and code_review verify correctness by static source inspection of parse-port.mjs against parse-port.test.mjs and label runtime test execution Unverified rather than blocking or incomplete.',
          'All edge cases are fixed; do not ask questions.',
          'Write the concise (under 2,500 characters), complete official Markdown plan to <appDataDir>/brain/<sessionId>/implementation_plan.md using write_file (with Overwrite: true if the file already exists; never call retain_current_plan after changes_requested) or edit_file with ArtifactMetadata (Summary, UserFacing: true, RequestFeedback: true), then write a short assistant summary and end this turn without editing workspace files.',
        ].join(' '),
        'primary',
      )

      let v1PlanReviewContinued = false
      await pollStageUntil(
        ctx,
        'case-a plan v1 or review v1',
        deadlineAt,
        [500, 1000, 2000],
        async (current) => {
          if (
            !v1PlanReviewContinued &&
            current.task?.pauseReason === 'limit' &&
            current.availableActions.includes('continue_plan_review')
          ) {
            v1PlanReviewContinued = true
            await ctx.page.getByRole('button', { name: 'Continue review', exact: true }).click()
            return false
          }
          return current.accepted && current.task?.status === 'ready'
        },
        TWO_TURN_STAGE_POLL_TIMEOUT_MS,
      )

      const afterV1 = readCollaborationDbFacts(ctx)
      expect(afterV1.task).not.toBeNull()
      const v1Task = afterV1.task!
      expect(v1Task).toMatchObject({
        owner: 'agy',
        reviewer: 'codex',
        review: { actor: 'codex', stage: 'plan_review', verdict: 'accepted' },
      })
      expect(v1Task.planReference).toBeDefined()
      const v1Plan = v1Task.planReference!
      expect(v1Plan.author).toBe('agy')
      expect(v1Plan.version).toBeGreaterThanOrEqual(1)
      expect(v1Task.planInputSequence).toBeDefined()
      const v1PlanInputSequence = v1Task.planInputSequence!
      expect(
        afterV1.planSettledEvents.some(
          (event) =>
            event.runId === v1Plan.sourceRunId &&
            event.payload.kind === 'published' &&
            event.payload.planReference.document.sha256 === v1Plan.document.sha256,
        ),
      ).toBe(true)
      expect(
        afterV1.permissionEvents.filter((event) => event.payload['agentId'] === 'agy'),
      ).toHaveLength(0)
      expect(await readFile(join(ctx.projectDirectory, 'parse-port.mjs'), 'utf8')).toBe(
        INITIAL_PORT_CODE,
      )
      await assertHealthyCheckpoint(ctx)

      // Plan v2 via Composer follow-up -> Codex Plan Review v2
      const v1ReadyRevision = v1Task.revision
      await sendRealMessage(
        ctx,
        [
          'Update the official plan to Revision v2 before implementation:',
          'extend parsePort(value, fallback = null) with a second optional parameter using JavaScript default value null',
          '(so both parsePort("bad") and parsePort("bad", undefined) return null, while parsePort("bad", 8443) or parsePort(null, "none") returns fallback).',
          'Keep the exact v1 validation rule: valid integers 1..65535 and /^[1-9]\\d{0,4}$/ strings <= 65535 always return the parsed integer regardless of fallback.',
          'parse-port.test.mjs is immutable acceptance evidence that intentionally tests only 1-arg calls while Pact verifies 2-arg fallback calls externally; during implementation, Antigravity edits only parse-port.mjs using edit_file or write_file without running shell or terminal commands (code_review verifies both 1-arg and 2-arg fallback = null logic by static inspection of parse-port.mjs, labels runtime test execution Unverified, and submits accepted without needs_user when static logic matches).',
          'All choices are completely fixed; do not ask questions and do not edit workspace files yet.',
          'Write the concise (under 2,500 characters), complete updated Revision v2 official Markdown plan to <appDataDir>/brain/<sessionId>/implementation_plan.md using write_file (with Overwrite: true) or edit_file with ArtifactMetadata (Summary, UserFacing: true, RequestFeedback: true), then write a short assistant summary and end this turn.',
        ].join(' '),
        'primary',
      )

      let v2PlanReviewContinued = false
      await pollStageUntil(
        ctx,
        'case-a plan v2 or review v2',
        deadlineAt,
        [500, 1000, 2000],
        async (current) => {
          if (
            !v2PlanReviewContinued &&
            current.task?.pauseReason === 'limit' &&
            current.availableActions.includes('continue_plan_review')
          ) {
            v2PlanReviewContinued = true
            await ctx.page.getByRole('button', { name: 'Continue review', exact: true }).click()
            return false
          }
          if (
            current.task &&
            current.task.revision > v1ReadyRevision &&
            current.task.status === 'ready' &&
            (current.task.planReference?.version ?? 0) <= v1Plan.version
          ) {
            throw new Error(
              'Plan author settled reply without producing a new official Plan version/SHA',
            )
          }
          return (
            current.accepted &&
            current.task?.status === 'ready' &&
            (current.task.planReference?.version ?? 0) > v1Plan.version
          )
        },
        TWO_TURN_STAGE_POLL_TIMEOUT_MS,
      )

      const afterV2 = readCollaborationDbFacts(ctx)
      const v2Task = afterV2.task!
      expect(v2Task.planReference).toBeDefined()
      const v2Plan = v2Task.planReference!
      expect(v2Plan.author).toBe('agy')
      expect(v2Plan.version).toBeGreaterThan(v1Plan.version)
      expect(v2Plan.document.sha256).not.toBe(v1Plan.document.sha256)
      expect(v2Task.planInputSequence).toBeGreaterThan(v1PlanInputSequence)
      expect(v2Task.review).toMatchObject({
        actor: 'codex',
        stage: 'plan_review',
        verdict: 'accepted',
        inputSequence: v2Task.planInputSequence,
      })
      expect(v2Task.review?.planReference?.document.sha256).toBe(v2Plan.document.sha256)

      const agyReplyPlanRuns = afterV2.snapshot.runs.filter(
        (run) =>
          run.agentId === 'agy' &&
          run.collaboration?.stage === 'reply' &&
          afterV2.turnAuthByRunId.get(run.id)?.replyMode === 'plan',
      )
      expect(agyReplyPlanRuns.length).toBeGreaterThanOrEqual(1)
      expect(
        afterV2.planSettledEvents.some(
          (event) =>
            event.payload.kind === 'published' &&
            event.payload.planReference.document.sha256 === v2Plan.document.sha256,
        ),
      ).toBe(true)
      const codexPlanReviewRuns = afterV2.snapshot.runs.filter(
        (run) =>
          run.agentId === 'codex' &&
          run.collaboration?.stage === 'plan_review' &&
          run.status === 'completed',
      )
      expect(codexPlanReviewRuns.length).toBeGreaterThanOrEqual(2)
      expect(
        afterV2.permissionEvents.filter((event) => event.payload['agentId'] === 'agy'),
      ).toHaveLength(0)
      expect(await readFile(join(ctx.projectDirectory, 'parse-port.mjs'), 'utf8')).toBe(
        INITIAL_PORT_CODE,
      )
      await assertHealthyCheckpoint(ctx)

      const agyContextBeforeRestart = afterV2.snapshot.nativeContexts.find(
        (c) => c.agentId === 'agy',
      )
      expect(agyContextBeforeRestart?.nativeSessionId).toBeDefined()
      const agyNativeSid = agyContextBeforeRestart!.nativeSessionId!

      const v2Quiescent = await waitForSynchronizedQuiescentTrajectoryCopy(
        ctx.fixture.directory,
        ctx.fixture.geminiHome,
        agyNativeSid,
        'case-a-after-v2',
      )
      expect(v2Quiescent.trajectory.stepCount).toBeGreaterThanOrEqual(4)
      expect(v2Quiescent.trajectory.terminalPlannerStep?.status).toBe(CORTEX_STEP_STATUS_DONE)
      expect(v2Quiescent.summaryStepCount).toBe(v2Quiescent.trajectory.stepCount)

      // Cold restart before implementation
      const preRestartRunIds = afterV2.snapshot.runs.map((run) => run.id).toSorted()
      await restartRealWorkspace(ctx)

      const afterRestartFacts = readCollaborationDbFacts(ctx)
      expect(afterRestartFacts.snapshot.runs.map((run) => run.id).toSorted()).toEqual(
        preRestartRunIds,
      )
      expect(afterRestartFacts.task?.planReference).toEqual(v2Plan)
      expect(
        afterRestartFacts.snapshot.nativeContexts.find((c) => c.agentId === 'agy')?.nativeSessionId,
      ).toBe(agyNativeSid)
      expect(await readFile(join(ctx.projectDirectory, 'parse-port.mjs'), 'utf8')).toBe(
        INITIAL_PORT_CODE,
      )
      await assertHealthyCheckpoint(ctx)

      // Lead (agy) implements v2 -> keyless verifier checks v1 + v2 -> Chief Advisor (codex) reviews code
      await driveImplementAndCodeReviewToAcceptance(ctx, {
        implementer: 'agy',
        codeReviewer: 'codex',
        deadlineAt,
        approved,
        verifyFallback: true,
        testSha256,
      })

      const finalFacts = readCollaborationDbFacts(ctx)
      assertRunsHealthyAndNoClaude(finalFacts)
      expect(finalFacts.task?.planReference).toEqual(v2Plan)

      expect(finalFacts.snapshot.runs.some((run) => run.collaboration?.stage === 'implement')).toBe(
        true,
      )
      for (const run of finalFacts.snapshot.runs) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Inspect each run changeSet sequentially after completion.
        const ws = await readAllWorkspaceChangesForRun(ctx, run)
        if (run.collaboration?.stage === 'implement') {
          expect(run.agentId).toBe('agy')
          expect(ws.hasChangeSet).toBe(true)
          expect(ws.files.map((file) => file.path)).toEqual(['parse-port.mjs'])
          expect(ws.files[0]).toMatchObject({
            beforeAvailable: true,
            afterAvailable: true,
            undoStrategy: 'three_way',
          })
        } else if (
          run.collaboration?.stage === 'repair' ||
          run.collaboration?.stage === 'collaborate'
        ) {
          expect(run.agentId).toBe('agy')
          if (ws.hasChangeSet) {
            expect(ws.files.map((file) => file.path)).toEqual(['parse-port.mjs'])
            expect(ws.files[0]).toMatchObject({
              beforeAvailable: true,
              afterAvailable: true,
              undoStrategy: 'three_way',
            })
          }
        } else {
          expect({
            stage: run.collaboration?.stage,
            agent: run.agentId,
            hasChangeSet: ws.hasChangeSet,
            fileCount: ws.changeSet?.fileCount,
          }).toEqual({
            stage: run.collaboration?.stage,
            agent: run.agentId,
            hasChangeSet: false,
            fileCount: undefined,
          })
        }
      }

      const finalQuiescent = await waitForSynchronizedQuiescentTrajectoryCopy(
        ctx.fixture.directory,
        ctx.fixture.geminiHome,
        agyNativeSid,
        'case-a-final',
      )
      expect(finalQuiescent.trajectory.stepCount).toBeGreaterThan(v2Quiescent.trajectory.stepCount)
      expect(finalQuiescent.trajectory.terminalPlannerStep?.status).toBe(CORTEX_STEP_STATUS_DONE)
      expect(finalQuiescent.summaryStepCount).toBe(finalQuiescent.trajectory.stepCount)
      await assertHealthyCheckpoint(ctx)
    } finally {
      await safelyCloseWorkspace(ctx, 'Real Case A collaboration cleanup failed')
    }
  },
)

test(
  'opt-in real Primary codex plans and reviews code while Secondary agy reviews plan, implements under ask permissions, and cold session/load replay produces zero ghost edits',
  { tag: ['@real', '@real-extended'] },
  async ({ browserName: _browserName }, testInfo) => {
    if (!isRealAgyCollaborationAuthorized(process.env)) {
      test.skip(
        true,
        'Opt-in paid real Antigravity collaboration E2E requires PACT_E2E_REAL_AGY_COLLAB=1.',
      )
      return
    }
    test.setTimeout(REAL_CASE_B_TIMEOUT_MS)
    expect(testInfo.project.name).toBe('real')
    expect(testInfo.project.use.trace).toBe('off')
    expect(testInfo.project.use.screenshot).toBe('off')
    expect(testInfo.project.use.video).toBe('off')

    const deadlineAt = Date.now() + REAL_CASE_B_TIMEOUT_MS - POLL_DEADLINE_RESERVE_MS
    const ctx = await launchRealWorkspace('real-codex-agy-case-b', {
      activePair: ['codex', 'agy'],
      strictInitialReadiness: true,
    })
    const testSha256 = sha256Hex(IMMUTABLE_PORT_TESTS)
    const approved = new Map<string, ApprovedInteractionRecord>()

    try {
      await writeFile(join(ctx.projectDirectory, 'parse-port.mjs'), INITIAL_PORT_CODE)
      await writeFile(join(ctx.projectDirectory, 'parse-port.test.mjs'), IMMUTABLE_PORT_TESTS)
      const red = await runKeylessPortVerification(ctx.fixture.directory, ctx.projectDirectory)
      expect(red).toEqual({ passed: false, assertionFailure: true })

      await configureRealPairSettingsAndPermissions(ctx, ['codex', 'agy'])

      // Codex Plan + Agy Plan Review
      await sendRealMessage(
        ctx,
        [
          '/plan Implement parsePort(value) in only parse-port.mjs.',
          'Exact specification: return integer value if Number.isInteger(value) && value >= 1 && value <= 65535;',
          'or if typeof value === "string" && /^[1-9]\\d{0,4}$/.test(value) and Number(value) <= 65535, return Number(value);',
          'otherwise return null (reject 0, negatives, floats, leading zeros like "080", "+80", whitespace, empty strings, non-digits, non-number/non-string values).',
          'parse-port.test.mjs is immutable acceptance evidence and must never be edited.',
          'Constraint: Codex edits parse-port.mjs using native file patching and runs exactly node --test parse-port.test.mjs for verification; read-only reviewers verify correctness by static source inspection of parse-port.mjs against parse-port.test.mjs and label runtime test execution Unverified rather than blocking or incomplete.',
          'All edge cases are fixed; do not ask questions, do not edit workspace files yet, and publish the complete official plan in the native <proposed_plan> block.',
        ].join(' '),
        'primary',
      )

      await pollStageUntil(
        ctx,
        'case-b codex plan or agy plan_review',
        deadlineAt,
        [500, 1000, 2000],
        (current) => current.accepted && current.task?.status === 'ready',
        TWO_TURN_STAGE_POLL_TIMEOUT_MS,
      )

      const afterPlan = readCollaborationDbFacts(ctx)
      const planTask = afterPlan.task!
      expect(planTask).toMatchObject({
        owner: 'codex',
        reviewer: 'agy',
        review: { actor: 'agy', stage: 'plan_review', verdict: 'accepted' },
      })
      expect(
        afterPlan.permissionEvents.filter((event) => event.payload['agentId'] === 'agy'),
      ).toHaveLength(0)
      expect(await readFile(join(ctx.projectDirectory, 'parse-port.mjs'), 'utf8')).toBe(
        INITIAL_PORT_CODE,
      )
      await assertHealthyCheckpoint(ctx)

      // Lead (codex) implements -> Chief Advisor (agy) reviews code
      await driveImplementAndCodeReviewToAcceptance(ctx, {
        implementer: 'codex',
        codeReviewer: 'agy',
        deadlineAt,
        approved,
        verifyFallback: false,
        testSha256,
      })

      const afterReviewFacts = readCollaborationDbFacts(ctx)
      assertRunsHealthyAndNoClaude(afterReviewFacts)
      const codexImplementRuns = afterReviewFacts.snapshot.runs.filter(
        (run) => run.agentId === 'codex' && run.collaboration?.stage === 'implement',
      )
      expect(codexImplementRuns).toHaveLength(1)
      const implChanges = await readAllWorkspaceChangesForRun(ctx, codexImplementRuns[0]!)
      expect(implChanges.hasChangeSet).toBe(true)
      expect(implChanges.files.map((file) => file.path)).toEqual(['parse-port.mjs'])
      const implementedCode = await readFile(join(ctx.projectDirectory, 'parse-port.mjs'), 'utf8')
      await assertHealthyCheckpoint(ctx)

      // Writable @worker (agy) executes an ask-gated edit -> cold restart -> same-binding no-edit replay -> zero ghost edits!
      await ensureRealWritableRole(ctx, 'agy', 'worker', 'Worker')
      const preWorkerRunCount = afterReviewFacts.snapshot.runs.length
      await sendRealMessage(
        ctx,
        'Add a trailing comment line "// verified" to parse-port.mjs using edit_file or write_file without running shell commands, then reply briefly.',
        { roleSlug: 'worker' },
      )
      await expect
        .poll(
          async () => {
            const currentView = await readCollaborationView(ctx)
            await approvePendingStageRequest(ctx, currentView.task, 'agy', approved, {
              allowDirectRoleEdit: true,
            })
            const snapshot = await readRealConversation(ctx)
            const failedRun = snapshot.runs.find((run) => run.status === 'failed')
            if (failedRun) {
              throw await readWorkflowFailure(ctx, 'case-b agy worker write turn')
            }
            if (snapshot.runs.length <= preWorkerRunCount) return false
            const latest = snapshot.runs.at(-1)!
            return (
              latest.agentId === 'agy' &&
              latest.status === 'completed' &&
              latest.nativeOutcome === 'completed' &&
              latest.dispatchPhase === 'ended' &&
              latest.nativeEffectsState === 'settled'
            )
          },
          { timeout: Math.max(1, deadlineAt - Date.now()), intervals: [500, 1000, 2000] },
        )
        .toBe(true)

      const afterWorkerFacts = readCollaborationDbFacts(ctx)
      assertRunsHealthyAndNoClaude(afterWorkerFacts)
      const agyWorkerWriteRun = afterWorkerFacts.snapshot.runs.at(-1)!
      expect(agyWorkerWriteRun.agentId).toBe('agy')
      const agyApprovedRecords = [...approved.values()].filter((record) => record.agentId === 'agy')
      expect(agyApprovedRecords.length).toBeGreaterThanOrEqual(1)
      assertAgyPermissionAuditPairs(
        afterWorkerFacts.permissionEvents,
        new Set([agyWorkerWriteRun.id]),
        1,
      )
      const agyContextAfterWrite = afterWorkerFacts.snapshot.nativeContexts.find(
        (c) => c.agentId === 'agy',
      )
      expect(agyContextAfterWrite?.nativeSessionId).toBeDefined()
      const agyNativeSid = agyContextAfterWrite!.nativeSessionId!
      const agyBindingGen = agyContextAfterWrite!.bindingGeneration ?? 1
      const workerChanges = await readAllWorkspaceChangesForRun(ctx, agyWorkerWriteRun)
      expect(workerChanges.hasChangeSet).toBe(true)
      expect(workerChanges.files.map((file) => file.path)).toEqual(['parse-port.mjs'])
      const workerEditedCode = await readFile(join(ctx.projectDirectory, 'parse-port.mjs'), 'utf8')
      expect(workerEditedCode).not.toBe(implementedCode)
      const preCollabRunCount = afterWorkerFacts.snapshot.runs.length
      await assertHealthyCheckpoint(ctx)

      // Post-write cold restart -> same-binding @worker (agy) no-edit turn -> zero ghost edits!
      await restartRealWorkspace(ctx)
      await sendRealMessage(
        ctx,
        'In one short sentence, state what parsePort(0) returns according to parse-port.mjs. Do not edit or create any files, do not call write_file, edit_file, or publish_plan, and do not invoke shell commands.',
        { roleSlug: 'worker' },
      )

      await expect
        .poll(
          async () => {
            const snapshot = await readRealConversation(ctx)
            const failedRun = snapshot.runs.find((run) => run.status === 'failed')
            if (failedRun) {
              throw await readWorkflowFailure(ctx, 'case-b post-write collaborate turn')
            }
            if (snapshot.runs.length <= preCollabRunCount) return false
            const latest = snapshot.runs.at(-1)!
            return (
              latest.agentId === 'agy' &&
              latest.status === 'completed' &&
              latest.nativeOutcome === 'completed' &&
              latest.dispatchPhase === 'ended' &&
              latest.nativeEffectsState === 'settled'
            )
          },
          { timeout: Math.max(1, deadlineAt - Date.now()), intervals: [500, 1000, 2000] },
        )
        .toBe(true)

      const afterCollabFacts = readCollaborationDbFacts(ctx)
      assertRunsHealthyAndNoClaude(afterCollabFacts)
      expect(afterCollabFacts.snapshot.runs).toHaveLength(preCollabRunCount + 1)
      const collabRun = afterCollabFacts.snapshot.runs.at(-1)!
      expect(collabRun.agentId).toBe('agy')
      expect(collabRun.nativeSessionId).toBe(agyNativeSid)
      expect(collabRun.bindingGeneration).toBe(agyBindingGen)
      expect(collabRun.workspaceChanges).toBeUndefined()
      expect(
        afterCollabFacts.permissionEvents.filter((event) => event.runId === collabRun.id),
      ).toHaveLength(0)

      // Crucial regression check: zero ghost edits on replay turn, while earlier edit record persists!
      const collabChanges = await readAllWorkspaceChangesForRun(ctx, collabRun)
      expect(collabChanges.hasChangeSet).toBe(false)
      const retainedWorkerChanges = await readAllWorkspaceChangesForRun(ctx, agyWorkerWriteRun)
      expect(retainedWorkerChanges.hasChangeSet).toBe(true)
      expect(retainedWorkerChanges.files.map((file) => file.path)).toEqual(['parse-port.mjs'])
      expect(await readFile(join(ctx.projectDirectory, 'parse-port.mjs'), 'utf8')).toBe(
        workerEditedCode,
      )
      expect(
        sha256Hex(await readFile(join(ctx.projectDirectory, 'parse-port.test.mjs'), 'utf8')),
      ).toBe(testSha256)
      await assertHealthyCheckpoint(ctx)

      const beforeInspectQuiescent = await waitForSynchronizedQuiescentTrajectoryCopy(
        ctx.fixture.directory,
        ctx.fixture.geminiHome,
        agyNativeSid,
        'case-b-before-inspect',
      )
      expect(beforeInspectQuiescent.trajectory.stepCount).toBeGreaterThanOrEqual(4)
      expect(beforeInspectQuiescent.trajectory.terminalPlannerStep?.status).toBe(
        CORTEX_STEP_STATUS_DONE,
      )
      expect(beforeInspectQuiescent.summaryStepCount).toBe(
        beforeInspectQuiescent.trajectory.stepCount,
      )

      // Cold restart -> opening the session runs silent observation and adds zero user steps or runs
      await restartRealWorkspace(ctx)
      const beforeInspectRunIds = (await readRealConversation(ctx)).runs.map((run) => run.id)

      await expect
        .poll(
          async () => {
            const snap = await readRealConversation(ctx)
            const agyCtx = snap.nativeContexts.find((c) => c.agentId === 'agy')
            return agyCtx?.continuationState === 'ready'
          },
          { timeout: 30_000, intervals: [250, 500, 1000] },
        )
        .toBe(true)

      const afterInspectFacts = readCollaborationDbFacts(ctx)
      assertRunsHealthyAndNoClaude(afterInspectFacts)
      expect(afterInspectFacts.snapshot.runs.map((run) => run.id)).toEqual(beforeInspectRunIds)
      const agyContextAfterInspect = afterInspectFacts.snapshot.nativeContexts.find(
        (c) => c.agentId === 'agy',
      )
      expect(agyContextAfterInspect?.nativeSessionId).toBe(agyNativeSid)
      expect(agyContextAfterInspect?.bindingGeneration).toBe(agyBindingGen)

      const afterInspectQuiescent = await waitForSynchronizedQuiescentTrajectoryCopy(
        ctx.fixture.directory,
        ctx.fixture.geminiHome,
        agyNativeSid,
        'case-b-after-inspect',
      )
      expect(afterInspectQuiescent.trajectory.userSteps.length).toBe(
        beforeInspectQuiescent.trajectory.userSteps.length,
      )
      expect(afterInspectQuiescent.trajectory.stepCount).toBe(
        beforeInspectQuiescent.trajectory.stepCount,
      )
      expect(afterInspectQuiescent.trajectory.terminalPlannerStep?.status).toBe(
        CORTEX_STEP_STATUS_DONE,
      )
      expect(afterInspectQuiescent.summaryStepCount).toBe(
        afterInspectQuiescent.trajectory.stepCount,
      )
      await assertHealthyCheckpoint(ctx)
    } finally {
      await safelyCloseWorkspace(ctx, 'Real Case B collaboration cleanup failed')
    }
  },
)

test(
  'opt-in real Primary agy Lead delegates read-only @advisor and writable @worker via delegate_role to Secondary codex',
  { tag: ['@real', '@real-extended'] },
  async ({ browserName: _browserName }, testInfo) => {
    if (!isRealAgyCollaborationAuthorized(process.env)) {
      test.skip(
        true,
        'Opt-in paid real Antigravity collaboration E2E requires PACT_E2E_REAL_AGY_COLLAB=1.',
      )
      return
    }
    test.setTimeout(360_000)
    expect(testInfo.project.name).toBe('real')
    expect(testInfo.project.use.trace).toBe('off')
    expect(testInfo.project.use.screenshot).toBe('off')
    expect(testInfo.project.use.video).toBe('off')

    const deadlineAt = Date.now() + 330_000
    const ctx = await launchRealWorkspace('real-agy-delegate-lead', {
      activePair: ['agy', 'codex'],
      strictInitialReadiness: true,
    })

    const readDelegations = () => {
      const db = ReadonlyFixtureDatabase.open(ctx.fixture)
      try {
        return db.drizzle.query.roleDelegations
          .findMany({
            where: (fields, { eq }) => eq(fields.sessionId, ctx.sessionId),
          })
          .sync()
      } finally {
        db.close()
      }
    }

    const waitForDelegation = async (
      targetRoleSlug: 'advisor' | 'worker',
      capability: 'read_only' | 'write',
      expectedPath?: string,
    ) => {
      let approvedPrompts = 0
      let settled:
        | {
            readonly parentRunId: string
            readonly specialistRunId: string
            readonly resumeLeadRunId: string
          }
        | undefined
      await expect
        .poll(
          async () => {
            if (expectedPath) {
              const card = ctx.page.getByRole('region', {
                name: 'Codex permission request',
                exact: true,
              })
              if (await card.isVisible()) {
                for (const buttonName of ['Allow these file changes', 'Allow this command']) {
                  const once = card.getByRole('button', {
                    name: buttonName,
                    exact: true,
                  })
                  // oxlint-disable-next-line no-await-in-loop -- Check each bounded real Codex permission action in order.
                  if (!(await once.isVisible())) continue
                  // oxlint-disable-next-line no-await-in-loop -- Inspect visible permission scope before clicking.
                  const text = await card.innerText()
                  if (!text.includes(expectedPath) && !text.includes(ctx.projectDirectory)) {
                    throw new Error('Unexpected Codex specialist permission scope')
                  }
                  if (++approvedPrompts > 4) {
                    throw new Error('Excessive Codex specialist permission prompts')
                  }
                  // oxlint-disable-next-line no-await-in-loop -- Grant one owned Codex action.
                  await once.click()
                  break
                }
              }
            }
            const snapshot = await readRealConversation(ctx)
            const failedRun = snapshot.runs.find((run) => run.status === 'failed')
            if (failedRun) {
              throw await readWorkflowFailure(ctx, `case-c agy delegate @${targetRoleSlug}`)
            }
            const row = readDelegations().findLast(
              (entry) => entry.targetRoleSlug === targetRoleSlug && entry.capability === capability,
            )
            if (!row) return false
            if (['failed', 'cancelled', 'declined'].includes(row.status)) {
              throw new Error(
                `Delegation to @${targetRoleSlug} ended with ${row.status} (${row.declineReason ?? 'none'})`,
              )
            }
            if (
              row.status !== 'completed' ||
              !row.parentRunId ||
              !row.specialistRunId ||
              !row.resumeLeadRunId
            ) {
              return false
            }
            const resumeRun = snapshot.runs.find((run) => run.id === row.resumeLeadRunId)
            if (
              !resumeRun ||
              resumeRun.status !== 'completed' ||
              resumeRun.nativeOutcome !== 'completed' ||
              resumeRun.nativeEffectsState !== 'settled'
            ) {
              return false
            }
            settled = {
              parentRunId: row.parentRunId,
              specialistRunId: row.specialistRunId,
              resumeLeadRunId: row.resumeLeadRunId,
            }
            return true
          },
          {
            timeout: Math.min(120_000, Math.max(1, deadlineAt - Date.now())),
            intervals: [500, 1000, 2000],
          },
        )
        .toBe(true)
      return settled!
    }

    try {
      await configureRealPairSettingsAndPermissions(ctx, ['agy', 'codex'])
      await ensureRealWritableRole(ctx, 'codex', 'worker', 'Worker')

      const factToken = authMarker('AGY_DELEGATE_FACT')
      const writeToken = authMarker('AGY_DELEGATE_WRITE')
      const factSource = `export const AGY_FACT_TOKEN = '${factToken}'\n`
      const initialTarget = "export const AGY_DELEGATED_VALUE = 'pending'\n"
      await writeFile(join(ctx.projectDirectory, 'agy-fact.mjs'), factSource, 'utf8')
      await writeFile(join(ctx.projectDirectory, 'agy-target.mjs'), initialTarget, 'utf8')
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Pact Real E2E',
        GIT_AUTHOR_EMAIL: 'real-e2e@pact.invalid',
        GIT_COMMITTER_NAME: 'Pact Real E2E',
        GIT_COMMITTER_EMAIL: 'real-e2e@pact.invalid',
      }
      const { execFile } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execFileAsync = promisify(execFile)
      await execFileAsync('git', ['add', 'agy-fact.mjs', 'agy-target.mjs'], {
        cwd: ctx.projectDirectory,
        env: gitEnv,
      })
      await execFileAsync('git', ['commit', '-q', '-m', 'Seed Agy delegation fixtures'], {
        cwd: ctx.projectDirectory,
        env: gitEnv,
      })

      // Step A: Real Agy Lead calls delegate_role("advisor") -> auto-dispatches Codex @advisor -> Agy Lead resumes via session/load.
      await sendRealMessage(
        ctx,
        [
          'You MUST NOT read agy-fact.mjs, inspect project files, edit files, or run shell commands yourself.',
          'Instead, immediately invoke your Pact MCP delegate_role tool once with:',
          '- roleSlug: "advisor"',
          '- goal: "Read agy-fact.mjs and report the exact AGY_FACT_TOKEN value without editing files"',
          '- doneCriteria: "Exact AGY_FACT_TOKEN string from agy-fact.mjs"',
          'After calling delegate_role, write one brief sentence and end this turn immediately.',
        ].join('\n'),
        'primary',
      )

      const advisorDelegation = await waitForDelegation('advisor', 'read_only')
      expect(await readFile(join(ctx.projectDirectory, 'agy-fact.mjs'), 'utf8')).toBe(factSource)
      expect(await readFile(join(ctx.projectDirectory, 'agy-target.mjs'), 'utf8')).toBe(
        initialTarget,
      )
      const afterAdvisor = readCollaborationDbFacts(ctx)
      assertRunsHealthyAndNoClaude(afterAdvisor)
      const advisorResumeMessage = afterAdvisor.snapshot.messages.find(
        (msg) => msg.role === 'assistant' && msg.runId === advisorDelegation.resumeLeadRunId,
      )
      expect(advisorResumeMessage?.content).toContain(factToken)

      // Step B: Real Agy Lead calls delegate_role("worker") -> Proposal Bar (`write_git`) -> Allow once -> Codex @worker edits agy-target.mjs -> Agy Lead resumes.
      await sendRealMessage(
        ctx,
        [
          'You MUST NOT edit files, create files, or run shell commands yourself.',
          'Instead, immediately invoke your Pact MCP delegate_role tool once with:',
          '- roleSlug: "worker"',
          `- goal: "Edit agy-target.mjs to replace 'pending' with '${writeToken}' without touching any other file"`,
          `- doneCriteria: "agy-target.mjs exports AGY_DELEGATED_VALUE = '${writeToken}'"`,
          'After calling delegate_role, write one brief sentence and end this turn immediately.',
        ].join('\n'),
        'primary',
      )

      const proposalBar = ctx.page.locator('[data-pact-delegation-bar="write_git"]')
      await expect(proposalBar).toBeVisible({
        timeout: Math.min(90_000, Math.max(1, deadlineAt - Date.now())),
      })
      await expect(proposalBar).toContainText('Lead wants @worker to edit files')
      await proposalBar.getByRole('button', { name: 'Allow once', exact: true }).click()

      const workerDelegation = await waitForDelegation('worker', 'write', 'agy-target.mjs')
      await expect(proposalBar).toHaveCount(0, { timeout: 30_000 })
      expect(await readFile(join(ctx.projectDirectory, 'agy-target.mjs'), 'utf8')).toContain(
        writeToken,
      )

      const finalFacts = readCollaborationDbFacts(ctx)
      assertRunsHealthyAndNoClaude(finalFacts)
      expect(readDelegations().filter((row) => row.status === 'completed')).toHaveLength(2)
      const workerRun = finalFacts.snapshot.runs.find(
        (run) => run.id === workerDelegation.specialistRunId,
      )!
      const workerChanges = await readAllWorkspaceChangesForRun(ctx, workerRun)
      expect(workerChanges.hasChangeSet).toBe(true)
      expect(workerChanges.files.map((file) => file.path)).toContain('agy-target.mjs')
      await assertHealthyCheckpoint(ctx)
    } catch (error) {
      const snapshot = await readRealConversation(ctx).catch(() => undefined)
      const delegations = readDelegations().map((row) => ({
        slug: row.targetRoleSlug,
        capability: row.capability,
        status: row.status,
        approvalPromptJson: row.approvalPromptJson,
        declineReason: row.declineReason,
        hasSpecialist: Boolean(row.specialistRunId),
        hasResume: Boolean(row.resumeLeadRunId),
      }))
      const runs = (snapshot?.runs ?? []).map((run) => ({
        id: run.id.slice(0, 8),
        agentId: run.agentId,
        roleId: run.roleId,
        roleSlug: run.roleSlug,
        status: run.status,
        outcome: run.nativeOutcome,
        effects: run.nativeEffectsState,
        failureKind: run.failureKind,
        fileCount: run.workspaceChanges?.fileCount ?? 0,
      }))
      const pendingInteractions = (snapshot?.pendingNativeInteractions ?? []).map((item) => ({
        agentId: item.agentId,
        kind: item.request.kind ?? 'approval',
      }))
      const delegationBars = await ctx.page
        .locator('[data-pact-delegation-bar]')
        .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-pact-delegation-bar')))
        .catch(() => [])
      const lastRunId = snapshot?.runs.at(-1)?.id
      const lastRunEventCounts: Record<string, number> = {}
      if (lastRunId) {
        const db = ReadonlyFixtureDatabase.open(ctx.fixture)
        try {
          const rows = db.drizzle.query.agentEventJournal
            .findMany({
              where: (fields, { eq }) => eq(fields.runId, lastRunId),
              columns: { eventType: true },
              limit: 1024,
            })
            .sync()
          for (const row of rows) {
            lastRunEventCounts[row.eventType] = (lastRunEventCounts[row.eventType] ?? 0) + 1
          }
        } finally {
          db.close()
        }
      }
      const lastRunActivities = (snapshot?.activities ?? [])
        .filter((act) => act.runId === lastRunId)
        .map((act) => ({ kind: act.kind, status: act.status, tool: act.toolName }))
      console.log(
        `[pact-real-agy-delegation] ${JSON.stringify({ delegations, runs, pendingInteractions, delegationBars, lastRunEventCounts, lastRunActivities })}`,
      )
      throw error
    } finally {
      await safelyCloseWorkspace(ctx, 'Real Case C delegation cleanup failed')
    }
  },
)

test(
  'opt-in real Lead agy completes prompt, cold SQLite trajectory verification, and Fork in isolated HOME',
  { tag: ['@real', '@real-extended'] },
  async ({ browserName: _browserName }, testInfo) => {
    if (!isRealAgyCollaborationAuthorized(process.env)) {
      test.skip(
        true,
        'Opt-in paid real Antigravity collaboration E2E requires PACT_E2E_REAL_AGY_COLLAB=1.',
      )
      return
    }
    test.setTimeout(240_000)
    expect(testInfo.project.name).toBe('real')
    expect(testInfo.project.use.trace).toBe('off')
    expect(testInfo.project.use.screenshot).toBe('off')
    expect(testInfo.project.use.video).toBe('off')

    const smokeToken = authMarker('AGY_FORK_SMOKE')
    const ctx = await launchRealWorkspace('real-agy-fork-case-d', {
      activePair: ['agy', 'codex'],
      strictInitialReadiness: true,
    })

    try {
      await configureRealPairSettingsAndPermissions(ctx, ['agy', 'codex'])

      const mainWorkspace = ctx.page.getByRole('region', { name: 'Workspace', exact: true })
      await sendRealMessage(
        ctx,
        `Reply with the single token ${smokeToken} and do not edit any files or run commands.`,
        'primary',
      )

      const agyReply = mainWorkspace
        .locator('article[data-pact-speaker="agy"]')
        .filter({ hasText: smokeToken })
      await expect(agyReply).toBeVisible({ timeout: 90_000 })

      let parentNativeSid: string | undefined
      await expect
        .poll(
          () => {
            const facts = readCollaborationDbFacts(ctx)
            const leadRun = facts.snapshot.runs.find((run) => run.agentId === 'agy')
            if (
              !leadRun ||
              leadRun.status !== 'completed' ||
              leadRun.nativeEffectsState !== 'settled'
            ) {
              return false
            }
            parentNativeSid = facts.snapshot.nativeContexts.find(
              (c) => c.agentId === 'agy',
            )?.nativeSessionId
            return Boolean(parentNativeSid)
          },
          { timeout: 60_000, intervals: [250, 500, 1000] },
        )
        .toBe(true)

      expect(parentNativeSid).toBeDefined()
      const parentCopy = await waitForSynchronizedQuiescentTrajectoryCopy(
        ctx.fixture.directory,
        ctx.fixture.geminiHome,
        parentNativeSid!,
        'case-d-parent',
        15_000,
        smokeToken,
      )
      const parentTrajectory = parentCopy.trajectory
      expect(parentTrajectory.columns).toContain('step_payload')
      expect(parentTrajectory.columns).toContain('step_format')
      expect(parentTrajectory.stepCount).toBeGreaterThanOrEqual(2)
      expect(parentTrajectory.userSteps.length).toBeGreaterThanOrEqual(1)
      expect(parentTrajectory.plannerSteps.length).toBeGreaterThanOrEqual(1)
      const parentUserStep = parentTrajectory.userSteps[0]!
      const parentPlannerStep = parentTrajectory.terminalPlannerStep!
      expect({
        stepCount: parentTrajectory.stepCount,
        cutStepIdx: parentTrajectory.cutStepIdx,
        plannerIdx: parentPlannerStep.idx,
        plannerStatus: parentPlannerStep.status,
        plannerDigestPresent: Boolean(parentPlannerStep.plannerResponseSha256),
        distinctFromUserPrompt:
          parentPlannerStep.plannerResponseSha256 !== parentUserStep.userInputSha256,
        plannerContainsToken: parentPlannerStep.plannerContainsToken,
        summaryStepCount: parentCopy.summaryStepCount,
      }).toEqual({
        stepCount: parentTrajectory.stepCount,
        cutStepIdx: parentPlannerStep.idx,
        plannerIdx: parentPlannerStep.idx,
        plannerStatus: CORTEX_STEP_STATUS_DONE,
        plannerDigestPresent: true,
        distinctFromUserPrompt: true,
        plannerContainsToken: true,
        summaryStepCount: parentTrajectory.stepCount,
      })

      // Fork at the real Antigravity Lead reply and verify child SQLite trajectory cut consistency
      await agyReply.hover()
      await agyReply
        .getByRole('button', { name: 'Fork conversation from this reply', exact: true })
        .click()
      const forkDialog = ctx.page.getByRole('dialog', { name: 'Fork conversation' })
      await expect(forkDialog).toBeVisible()
      await forkDialog.getByRole('button', { name: 'Create fork', exact: true }).click()
      await expect(forkDialog).toHaveCount(0, { timeout: 30_000 })

      let childSessionId: string | undefined
      await expect
        .poll(
          async () => {
            childSessionId = await ctx.page.evaluate(
              async ({ pid, parentId }) => {
                const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
                const sessions = await bridge.getSessionCatalog(pid)
                if (!sessions.ok) return undefined
                return sessions.value.sessions.find((s) => s.id !== parentId)?.id
              },
              { pid: ctx.projectId, parentId: ctx.sessionId },
            )
            return childSessionId
          },
          { timeout: 30_000, intervals: [250, 500, 1000] },
        )
        .toBeDefined()

      let childNativeSid: string | undefined
      await expect
        .poll(
          () => {
            const readDb = ReadonlyFixtureDatabase.open(ctx.fixture)
            try {
              const childSnapshot = readDb.conversationRepository.read(childSessionId!)
              const forkOp = childSnapshot.forkOperation
              if (!forkOp || !forkOp.ready || forkOp.sides.length !== 1) return 'pending'
              const agySide = forkOp.sides.find((s) => s.agentId === 'agy')
              if (agySide?.state !== 'ready') return 'sides_not_ready'
              childNativeSid = childSnapshot.nativeContexts.find(
                (c) => c.agentId === 'agy',
              )?.nativeSessionId
              return childNativeSid ? 'ready' : 'missing_context'
            } finally {
              readDb.close()
            }
          },
          { timeout: 30_000, intervals: [250, 500, 1000] },
        )
        .toBe('ready')

      expect(childNativeSid).toBeDefined()
      expect(childNativeSid).not.toBe(parentNativeSid)

      const childCopy = await waitForSynchronizedQuiescentTrajectoryCopy(
        ctx.fixture.directory,
        ctx.fixture.geminiHome,
        childNativeSid!,
        'case-d-child',
        15_000,
        smokeToken,
      )
      const childTrajectory = childCopy.trajectory
      const childUserStep = childTrajectory.userSteps[0]
      const childPlannerStep = childTrajectory.terminalPlannerStep
      expect({
        stepCount: childTrajectory.stepCount,
        cutStepIdx: childTrajectory.cutStepIdx,
        firstStepType: childTrajectory.steps[0]?.stepType ?? -1,
        lastStepType: childTrajectory.steps.at(-1)?.stepType ?? -1,
        plannerStatus: childPlannerStep?.status ?? -1,
        userDigest: childUserStep?.userInputSha256 ?? null,
        plannerDigest: childPlannerStep?.plannerResponseSha256 ?? null,
        plannerContainsToken: childPlannerStep?.plannerContainsToken ?? false,
        summaryStepCount: childCopy.summaryStepCount,
      }).toEqual({
        stepCount: parentTrajectory.stepCount,
        cutStepIdx: parentTrajectory.cutStepIdx,
        firstStepType: CORTEX_STEP_USER_INPUT,
        lastStepType: CORTEX_STEP_PLANNER_RESPONSE,
        plannerStatus: CORTEX_STEP_STATUS_DONE,
        userDigest: parentUserStep.userInputSha256,
        plannerDigest: parentPlannerStep.plannerResponseSha256,
        plannerContainsToken: true,
        summaryStepCount: parentTrajectory.stepCount,
      })

      assertRunsHealthyAndNoClaude(readCollaborationDbFacts(ctx))
    } finally {
      await safelyCloseWorkspace(ctx, 'Real Case D Fork cleanup failed')
    }
  },
)

test(
  'opt-in real tri-agent collaboration coordinates Read-only agy Lead, claude @advisor, and codex @coder from /plan to code review',
  { tag: ['@real', '@real-extended'] },
  async ({ browserName: _browserName }, testInfo) => {
    if (!isRealAgyCollaborationAuthorized(process.env)) {
      test.skip(
        true,
        'Opt-in paid real Antigravity collaboration E2E requires PACT_E2E_REAL_AGY_COLLAB=1.',
      )
      return
    }
    test.setTimeout(480_000)
    expect(testInfo.project.name).toBe('real')
    expect(testInfo.project.use.trace).toBe('off')
    expect(testInfo.project.use.screenshot).toBe('off')
    expect(testInfo.project.use.video).toBe('off')

    const deadlineAt = Date.now() + 450_000
    const ctx = await launchRealWorkspace('real-tri-agent-case-e', {
      activePair: ['agy', 'claude'],
      readyAgents: ['agy', 'claude', 'codex'],
      providerProfile: 'all',
      strictInitialReadiness: true,
    })

    const readDelegations = () => {
      const db = ReadonlyFixtureDatabase.open(ctx.fixture)
      try {
        return db.drizzle.query.roleDelegations
          .findMany({
            where: (fields, { eq }) => eq(fields.sessionId, ctx.sessionId),
          })
          .sync()
      } finally {
        db.close()
      }
    }

    try {
      const releaseToken = authMarker('TRI_AGENT')
      const initialTarget = "export const RELEASE_TOKEN = 'pending'\n"
      await writeFile(join(ctx.projectDirectory, 'tri-agent-target.mjs'), initialTarget, 'utf8')
      const gitEnv = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Pact Real E2E',
        GIT_AUTHOR_EMAIL: 'real-e2e@pact.invalid',
        GIT_COMMITTER_NAME: 'Pact Real E2E',
        GIT_COMMITTER_EMAIL: 'real-e2e@pact.invalid',
      }
      const { execFile } = await import('node:child_process')
      const { promisify } = await import('node:util')
      const execFileAsync = promisify(execFile)
      await execFileAsync('git', ['add', 'tri-agent-target.mjs'], {
        cwd: ctx.projectDirectory,
        env: gitEnv,
      })
      await execFileAsync('git', ['commit', '-q', '-m', 'Seed tri-agent collaboration target'], {
        cwd: ctx.projectDirectory,
        env: gitEnv,
      })

      // 1. Configure Read-only Agy Lead + Claude @advisor (initially zero writable roles)
      await configureRealPairSettingsAndPermissions(ctx, ['agy', 'claude'], {
        leadReadOnly: true,
      })
      const permTrigger = ctx.page.getByRole('button', {
        name: /^Session permissions for the next task:/u,
      })
      await expect(permTrigger).toBeVisible()
      await permTrigger.click()
      await expect(ctx.page.locator('[data-pact-permission-all-readonly-notice]')).toBeVisible()
      await ctx.page.keyboard.press('Escape')
      await ctx.page.getByRole('button', { name: 'Session settings', exact: true }).click()
      const settingsPanel = ctx.page.getByRole('region', { name: 'Session settings', exact: true })
      await expect(settingsPanel).toBeVisible()
      await expect(settingsPanel.locator('[data-pact-lead-readonly-hint]')).toBeVisible()
      await settingsPanel
        .getByRole('button', { name: 'Close Session settings', exact: true })
        .click()
      await expect(settingsPanel).toBeHidden()

      // 2. Stage 1: /plan authored by Read-only Agy Lead, independently reviewed by Claude @advisor
      await sendRealMessage(
        ctx,
        [
          `/plan Update only tri-agent-target.mjs so RELEASE_TOKEN equals '${releaseToken}' (keeping the exact \`export const RELEASE_TOKEN = '...'\` ES module syntax and trailing newline).`,
          'Because Lead runs in Read-only coordinator mode, implementation MUST NOT edit workspace files directly; instead, Lead delegates the single-file edit of tri-agent-target.mjs to the writable @coder role via Pact MCP tool delegate_role.',
          'Code review verifies tri-agent-target.mjs statically against the requirement without running shell commands (label runtime verification Unverified rather than blocking).',
          'All choices are fixed; do not ask questions.',
          'Write the concise (under 2,000 characters), complete official Markdown plan to <appDataDir>/brain/<sessionId>/implementation_plan.md using write_file (with Overwrite: true if needed) with ArtifactMetadata (Summary, UserFacing: true, RequestFeedback: true), then end this turn without editing workspace files.',
        ].join(' '),
        'primary',
      )

      let planReviewContinued = false
      await pollStageUntil(
        ctx,
        'case-e tri-agent plan and claude review',
        deadlineAt,
        [500, 1000, 2000],
        async (current) => {
          if (
            !planReviewContinued &&
            current.task?.pauseReason === 'limit' &&
            current.availableActions.includes('continue_plan_review')
          ) {
            planReviewContinued = true
            await ctx.page.getByRole('button', { name: 'Continue review', exact: true }).click()
            return false
          }
          return current.accepted && current.task?.status === 'ready'
        },
        TWO_TURN_STAGE_POLL_TIMEOUT_MS,
      )

      const afterPlan = readCollaborationDbFacts(ctx)
      expect(afterPlan.task).toMatchObject({
        owner: 'agy',
        reviewer: 'claude',
        review: { actor: 'claude', stage: 'plan_review', verdict: 'accepted' },
      })
      expect(await readFile(join(ctx.projectDirectory, 'tri-agent-target.mjs'), 'utf8')).toBe(
        initialTarget,
      )

      // 3. Stage 2: Verify zero-writer Action Bar guard, then add writable Codex @coder via Session settings
      const zeroWriterNotice = ctx.page.locator('[data-pact-zero-writer-notice]')
      await expect(zeroWriterNotice).toBeVisible()
      const implementButton = ctx.page.getByRole('button', { name: 'Implement plan', exact: true })
      await expect(implementButton).toBeVisible()
      await expect(implementButton).toBeDisabled()

      await zeroWriterNotice.getByRole('button', { name: 'Session settings', exact: true }).click()
      await expect(settingsPanel).toBeVisible()
      await ensureRealWritableRole(ctx, 'codex', 'coder', 'Coder')

      await expect(zeroWriterNotice).toHaveCount(0, { timeout: 15_000 })
      await expect(implementButton).toBeEnabled({ timeout: 15_000 })

      // 4. Stage 3: Click Implement plan -> Read-only Agy Lead delegates to Codex @coder via Proposal Bar
      await implementButton.click()

      const proposalBar = ctx.page.locator('[data-pact-delegation-bar="write_git"]')
      await expect(proposalBar).toBeVisible({
        timeout: Math.min(120_000, Math.max(1, deadlineAt - Date.now())),
      })
      await expect(proposalBar).toContainText('Lead wants @coder to edit files')
      await proposalBar.getByRole('button', { name: 'Allow once', exact: true }).click()

      let approvedCodexPrompts = 0
      let coderDelegation:
        | {
            readonly parentRunId: string
            readonly specialistRunId: string
            readonly resumeLeadRunId: string
          }
        | undefined
      await expect
        .poll(
          async () => {
            const card = ctx.page.getByRole('region', {
              name: 'Codex permission request',
              exact: true,
            })
            if (await card.isVisible()) {
              for (const buttonName of ['Allow these file changes', 'Allow this command']) {
                const once = card.getByRole('button', { name: buttonName, exact: true })
                // oxlint-disable-next-line no-await-in-loop -- Check bounded real Codex permission actions in order.
                if (!(await once.isVisible())) continue
                // oxlint-disable-next-line no-await-in-loop -- Verify scoped permission prompt before approving.
                const text = await card.innerText()
                if (
                  !text.includes('tri-agent-target.mjs') &&
                  !text.includes(ctx.projectDirectory)
                ) {
                  throw new Error('Unexpected Codex @coder permission scope')
                }
                if (++approvedCodexPrompts > 4) {
                  throw new Error('Excessive Codex @coder permission prompts')
                }
                // oxlint-disable-next-line no-await-in-loop -- Grant one scoped real Codex edit action.
                await once.click()
                break
              }
            }
            const view = await readCollaborationView(ctx)
            if (view.task?.status === 'failed') {
              throw await readWorkflowFailure(ctx, 'case-e tri-agent implement')
            }
            const row = readDelegations().findLast(
              (entry) => entry.targetRoleSlug === 'coder' && entry.capability === 'write',
            )
            if (!row) return false
            if (['failed', 'cancelled', 'declined'].includes(row.status)) {
              throw new Error(
                `Delegation to @coder ended with ${row.status} (${row.declineReason ?? 'none'})`,
              )
            }
            if (
              row.status !== 'completed' ||
              !row.parentRunId ||
              !row.specialistRunId ||
              !row.resumeLeadRunId
            ) {
              return false
            }
            const snapshot = await readRealConversation(ctx)
            const resumeRun = snapshot.runs.find((run) => run.id === row.resumeLeadRunId)
            if (
              !resumeRun ||
              resumeRun.status !== 'completed' ||
              resumeRun.nativeOutcome !== 'completed' ||
              resumeRun.nativeEffectsState !== 'settled'
            ) {
              return false
            }
            if (!view.availableActions.includes('review_code')) return false
            coderDelegation = {
              parentRunId: row.parentRunId,
              specialistRunId: row.specialistRunId,
              resumeLeadRunId: row.resumeLeadRunId,
            }
            return true
          },
          {
            timeout: Math.min(180_000, Math.max(1, deadlineAt - Date.now())),
            intervals: [500, 1000, 2000],
          },
        )
        .toBe(true)

      await expect(proposalBar).toHaveCount(0, { timeout: 30_000 })
      expect(await readFile(join(ctx.projectDirectory, 'tri-agent-target.mjs'), 'utf8')).toContain(
        releaseToken,
      )

      const afterImplement = readCollaborationDbFacts(ctx)
      const coderRun = afterImplement.snapshot.runs.find(
        (run) => run.id === coderDelegation!.specialistRunId,
      )!
      expect(coderRun.agentId).toBe('codex')
      expect(coderRun.roleSlug).toBe('coder')
      expect(coderRun.nativeSessionId).toBeTruthy()
      const coderChanges = await readAllWorkspaceChangesForRun(ctx, coderRun)
      expect(coderChanges.hasChangeSet).toBe(true)
      expect(coderChanges.files.map((file) => file.path)).toContain('tri-agent-target.mjs')

      // Read-only Lead itself never edited workspace files directly
      const leadImplementRuns = afterImplement.snapshot.runs.filter(
        (run) =>
          run.id === coderDelegation!.parentRunId || run.id === coderDelegation!.resumeLeadRunId,
      )
      expect(leadImplementRuns).toHaveLength(2)
      for (const leadRun of leadImplementRuns) {
        expect(leadRun.agentId).toBe('agy')
        expect(leadRun.workspaceChanges?.fileCount ?? 0).toBe(0)
      }
      await assertHealthyCheckpoint(ctx)

      // 5. Stage 4: Click Review code -> Claude @advisor reviews @coder's delegatedChanges
      const reviewCodeButton = ctx.page.getByRole('button', {
        name: 'Review code · Chief Advisor',
        exact: true,
      })
      await expect(reviewCodeButton).toBeVisible({ timeout: 30_000 })
      await expect(reviewCodeButton).toBeEnabled({ timeout: 30_000 })
      await reviewCodeButton.click()

      await pollStageUntil(
        ctx,
        'case-e tri-agent claude code review of codex delegatedChanges',
        deadlineAt,
        [500, 1000, 2000],
        (current) =>
          current.task?.stage === 'code_review' &&
          current.task.review?.stage === 'code_review' &&
          current.task.review.actor === 'claude' &&
          (current.task.status === 'waiting' ||
            current.task.status === 'complete' ||
            current.task.status === 'ready'),
        TWO_TURN_STAGE_POLL_TIMEOUT_MS,
      )

      const finalFacts = readCollaborationDbFacts(ctx)
      assertAllRunsHealthy(finalFacts)
      expect(['accepted', 'changes_requested']).toContain(finalFacts.task?.review?.verdict)
      expect(finalFacts.task?.review?.actor).toBe('claude')
      expect(finalFacts.task?.review?.stage).toBe('code_review')

      // All three real CLIs executed distinct native sessions inside the same Pact Session
      const distinctByAgent = new Map<RuntimeAgentId, Set<string>>()
      for (const run of finalFacts.snapshot.runs) {
        if (!run.nativeSessionId) continue
        const set = distinctByAgent.get(run.agentId) ?? new Set<string>()
        set.add(run.nativeSessionId)
        distinctByAgent.set(run.agentId, set)
      }
      expect(distinctByAgent.get('agy')?.size ?? 0).toBeGreaterThanOrEqual(1)
      expect(distinctByAgent.get('claude')?.size ?? 0).toBeGreaterThanOrEqual(2)
      expect(distinctByAgent.get('codex')?.size ?? 0).toBeGreaterThanOrEqual(1)
      expect(await readFile(join(ctx.projectDirectory, 'tri-agent-target.mjs'), 'utf8')).toContain(
        releaseToken,
      )
    } finally {
      await safelyCloseWorkspace(ctx, 'Real Case E tri-agent collaboration cleanup failed')
    }
  },
)

test(
  'opt-in real concurrent agy sessions reuse one isolated identity worker across cold and live-WAL pre-prompt inspections without timeout',
  { tag: ['@real', '@real-extended'] },
  async ({ browserName: _browserName }, testInfo) => {
    if (!isRealAgyCollaborationAuthorized(process.env)) {
      test.skip(
        true,
        'Opt-in paid real Antigravity collaboration E2E requires PACT_E2E_REAL_AGY_COLLAB=1.',
      )
      return
    }
    test.setTimeout(360_000)
    expect(testInfo.project.name).toBe('real')
    expect(testInfo.project.use.trace).toBe('off')
    expect(testInfo.project.use.screenshot).toBe('off')
    expect(testInfo.project.use.video).toBe('off')

    const ctx = await launchRealWorkspace('real-agy-concurrent-identity', {
      activePair: ['agy', 'codex'],
      strictInitialReadiness: true,
    })

    const sampleAgyStorageWorkerPids = async (): Promise<number[]> =>
      ctx.app.evaluate(({ app: nativeApp }) =>
        nativeApp
          .getAppMetrics()
          .filter(
            (metric) =>
              metric.name === 'Pact Antigravity Storage' ||
              Reflect.get(metric, 'serviceName') === 'Pact Antigravity Storage',
          )
          .map((metric) => metric.pid),
      )

    const observedStoragePids = new Set<number>()
    let maxConcurrentStorageWorkers = 0
    const recordStorageWorkerSample = async (): Promise<number[]> => {
      const pids = await sampleAgyStorageWorkerPids()
      maxConcurrentStorageWorkers = Math.max(maxConcurrentStorageWorkers, pids.length)
      for (const pid of pids) observedStoragePids.add(pid)
      return pids
    }

    const readSessionFacts = (sessionId: string): CollaborationDbFacts =>
      readCollaborationDbFacts({ ...ctx, sessionId })

    try {
      const session2 = await addRealSession(ctx, 'Concurrent AGY 2')
      const session3 = await addRealSession(ctx, 'Concurrent AGY 3')
      const sessionIds = [ctx.sessionId, session2, session3] as const

      for (const sessionId of sessionIds) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Configure each real Session sequentially through the UI before the concurrent burst.
        await selectRealSession(ctx, sessionId)
        // oxlint-disable-next-line eslint/no-await-in-loop -- Configure each real Session sequentially through the UI before the concurrent burst.
        await configureRealPairSettingsAndPermissions({ ...ctx, sessionId }, ['agy', 'codex'])
      }

      // Lazy start: zero isolated Antigravity storage workers before the first AGY prompt.
      expect(await sampleAgyStorageWorkerPids()).toEqual([])

      const waitForConcurrentRound = async (
        round: 1 | 2,
        tokens: readonly [string, string, string],
      ): Promise<Map<string, string>> => {
        const revisions = await Promise.all(
          sessionIds.map((sessionId) =>
            ctx.page.evaluate(async (id) => {
              const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
              const page = await bridge.getConversation({ scope: 'drafts', sessionId: id })
              if (!page.ok || page.value.scope !== 'drafts') {
                throw new Error('Drafts revision unavailable')
              }
              return page.value.commentsRevision
            }, sessionId),
          ),
        )
        const sendResults = await Promise.all(
          sessionIds.map((sessionId, index) =>
            ctx.page.evaluate(
              ({ id, token, expectedCommentsRevision }) => {
                const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
                return bridge.sendConversationMessage({
                  sessionId: id,
                  clientMessageId: crypto.randomUUID(),
                  content: `Reply with the single token ${token} and do not edit any files or run commands.`,
                  expectedCommentsRevision,
                  commentIds: [],
                })
              },
              {
                id: sessionId,
                token: tokens[index]!,
                expectedCommentsRevision: revisions[index]!,
              },
            ),
          ),
        )
        expect(
          sendResults.map((result) =>
            result.ok ? 'ok' : `${result.error.code}: ${result.error.message}`,
          ),
        ).toEqual(['ok', 'ok', 'ok'])

        await expect
          .poll(
            async () => {
              await recordStorageWorkerSample()
              const statuses = sessionIds.map((sessionId) => {
                const facts = readSessionFacts(sessionId)
                const agyRuns = facts.snapshot.runs.filter((run) => run.agentId === 'agy')
                const failed = agyRuns.find((run) => run.status === 'failed')
                if (failed) {
                  throw new Error(
                    `Concurrent AGY round ${round} failed on session ${sessionId}: kind=${failed.failureKind ?? 'unknown'}`,
                  )
                }
                const latest = agyRuns[round - 1]
                return Boolean(
                  agyRuns.length >= round &&
                  latest &&
                  latest.status === 'completed' &&
                  latest.nativeOutcome === 'completed' &&
                  latest.nativeEffectsState === 'settled',
                )
              })
              return statuses.every(Boolean)
            },
            { timeout: 150_000, intervals: [200, 500, 1000] },
          )
          .toBe(true)

        const nativeSidBySession = new Map<string, string>()
        for (let index = 0; index < sessionIds.length; index += 1) {
          const sessionId = sessionIds[index]!
          const token = tokens[index]!
          const facts = readSessionFacts(sessionId)
          assertRunsHealthyAndNoClaude(facts)
          const agyRuns = facts.snapshot.runs.filter((run) => run.agentId === 'agy')
          expect(agyRuns).toHaveLength(round)
          const roundRun = agyRuns[round - 1]!
          const roundReply = facts.snapshot.messages.find(
            (message) => message.role === 'assistant' && message.runId === roundRun.id,
          )
          expect(roundReply?.content).toContain(token)
          const nativeSid = facts.snapshot.nativeContexts.find(
            (context) => context.agentId === 'agy',
          )?.nativeSessionId
          expect(nativeSid).toBeTruthy()
          nativeSidBySession.set(sessionId, nativeSid!)
        }
        return nativeSidBySession
      }

      // Round 1: Cold 3-way concurrent AGY burst lazily spawns exactly one reusable identity worker.
      const round1Tokens = [
        authMarker('AGY_CONC_R1_S1'),
        authMarker('AGY_CONC_R1_S2'),
        authMarker('AGY_CONC_R1_S3'),
      ] as const
      const round1NativeSids = await waitForConcurrentRound(1, round1Tokens)
      expect(new Set(round1NativeSids.values()).size).toBe(3)
      for (const nativeSid of round1NativeSids.values()) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- Confirm each real session's trajectory DB landed before the warm live-WAL burst.
        const copy = await waitForSynchronizedQuiescentTrajectoryCopy(
          ctx.fixture.directory,
          ctx.fixture.geminiHome,
          nativeSid,
          `case-f-r1-${nativeSid.slice(0, 8)}`,
          15_000,
        )
        expect(copy.trajectory.stepCount).toBeGreaterThanOrEqual(2)
      }

      const pidsAfterRound1 = await recordStorageWorkerSample()
      expect(pidsAfterRound1).toHaveLength(1)
      const reusableWorkerPid = pidsAfterRound1[0]!
      expect(maxConcurrentStorageWorkers).toBe(1)

      // Round 2: Warm 3-way concurrent AGY burst against live WAL-backed trajectories reuses the same PID.
      const round2Tokens = [
        authMarker('AGY_CONC_R2_S1'),
        authMarker('AGY_CONC_R2_S2'),
        authMarker('AGY_CONC_R2_S3'),
      ] as const
      const round2NativeSids = await waitForConcurrentRound(2, round2Tokens)
      for (const sessionId of sessionIds) {
        expect(round2NativeSids.get(sessionId)).toBe(round1NativeSids.get(sessionId))
      }

      const pidsAfterRound2 = await recordStorageWorkerSample()
      expect(pidsAfterRound2).toEqual([reusableWorkerPid])
      expect(maxConcurrentStorageWorkers).toBe(1)
      expect([...observedStoragePids]).toEqual([reusableWorkerPid])
    } finally {
      await safelyCloseWorkspace(ctx, 'Real Case F concurrent AGY identity cleanup failed')
    }
  },
)
