import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import type { AgyToolState } from './types.js'

import { buildCompactArgsFingerprint, validateAgyFrame } from './frame-validator.js'
import {
  createAgyReadOnlyCommandGrant,
  hasAgySecurityWarningOption,
  isAgyReadOnlyCommandGrantCurrent,
} from './readonly-command.js'

const tempDirs: string[] = []
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeWorkspaceFixture() {
  const root = await mkdtemp(join(tmpdir(), 'pact-agy-ro-cmd-'))
  tempDirs.push(root)
  const cwd = join(root, 'repo')
  const appDataDir = join(root, 'app-data')
  const outsideFile = join(root, 'secret.txt')
  await mkdir(join(cwd, 'src', 'nested'), { recursive: true })
  await mkdir(join(cwd, 'sub'), { recursive: true })
  await mkdir(appDataDir, { recursive: true })
  await writeFile(join(cwd, 'README.md'), 'hello world\n')
  await writeFile(join(cwd, 'src', 'a.ts'), 'export const alpha = 1\n')
  await writeFile(join(cwd, 'src', 'nested', 'b.ts'), 'export const beta = 2\n')
  await writeFile(join(cwd, 'sub', 'local.txt'), 'local\n')
  await writeFile(outsideFile, 'top-secret\n')
  return { root, cwd, appDataDir, outsideFile }
}

function makePermissionGrantInput(params: {
  readonly cwd: string
  readonly appDataDirs: readonly string[]
  readonly args: Record<string, unknown>
  readonly toolCallExtra?: Record<string, unknown>
  readonly existingTool?: AgyToolState
  readonly platform?: NodeJS.Platform
}) {
  const toolCall: Record<string, unknown> = {
    toolCallId: 'tc-ro-cmd',
    name: 'run_command',
    kind: 'execute',
    status: 'pending',
    args: params.args,
    rawInput: params.args,
    ...params.toolCallExtra,
  }
  const validated = validateAgyFrame(
    {
      kind: 'server_request',
      seq: 1,
      rpcId: 1,
      method: 'session/request_permission',
      message: {
        jsonrpc: '2.0',
        id: 1,
        method: 'session/request_permission',
        params: { sessionId: 'sid-1', toolCall },
      },
    },
    'sid-1',
    undefined,
    undefined,
  )
  return {
    exactToolName: validated.explicitToolName ?? '',
    toolCall,
    validated,
    argsEvidence: validated.argsEvidence,
    cwd: params.cwd,
    appDataDirs: params.appDataDirs,
    existingTool: params.existingTool,
    platform: params.platform ?? 'darwin',
  }
}

function makeTrackedState(
  args: Record<string, unknown>,
  extra?: Partial<AgyToolState>,
): AgyToolState {
  const observedArgsFingerprint = buildCompactArgsFingerprint(args, true)
  return {
    toolCallId: 'tc-ro-cmd',
    name: 'run_command',
    explicitToolName: 'run_command',
    observedKind: 'execute',
    title: 'run_command',
    status: 'pending',
    reservedBytes: 0,
    startedEmitted: false,
    completedEmitted: false,
    pendingPermissionCount: 1,
    observedArgsFingerprint,
    ...extra,
  }
}

describe('AgyReadOnlyCommandGrant', () => {
  it('detects agy.security.warning metadata on any permission option (R17)', () => {
    expect(hasAgySecurityWarningOption(undefined)).toBe(false)
    expect(
      hasAgySecurityWarningOption([
        { optionId: 'allow_once', kind: 'allow_once', _meta: { other: true } },
        { optionId: 'reject_once', kind: 'reject_once' },
      ]),
    ).toBe(false)
    expect(
      hasAgySecurityWarningOption([
        {
          optionId: 'allow_once',
          kind: 'allow_once',
          _meta: { 'agy.security.warning': 'Command may modify state' },
        },
      ]),
    ).toBe(true)
    expect(
      hasAgySecurityWarningOption([
        { optionId: 'reject_once', kind: 'reject_once', _meta: { 'agy.security.warning': '' } },
      ]),
    ).toBe(true)
  })

  it('admits real AGY 1.6.7 verified read-only inspection commands with omitted or explicit Cwd (R03)', async () => {
    const { cwd, appDataDir } = await makeWorkspaceFixture()
    const allowedCommands = [
      'git status --short && git diff src/a.ts',
      'grep -rn "AgyStorageOperations\\|ElectronParentPortAgyStorageTransport\\|AgyStorageRunner" src/',
      'git status -s -b',
      'git --no-pager diff --stat',
      'git diff --cached',
      'git diff HEAD -- src/a.ts',
      'git diff main...HEAD',
      'git diff -U5 src/a.ts',
      'git log -n 10 --oneline',
      'git log -5 --stat',
      'git show HEAD',
      'git show --stat HEAD',
      'rg -n --glob="*.ts" "alpha" src/',
      'grep -E "alpha|beta" src/a.ts | head -n 20',
      'grep -rn -e "-pattern" src/',
      'grep -rn -- "-pattern" src/',
      'grep -rn "alpha"',
      'ls -la src/',
      'ls',
      'head -n 20 README.md',
      'tail -n 10 src/a.ts',
      'wc -l src/a.ts',
      'nl -ba src/a.ts',
      'cat README.md | wc -l',
      'cat src/a.ts | grep -v beta | head -n 5',
    ]

    for (const commandLine of allowedCommands) {
      const args = {
        CommandLine: commandLine,
        WaitMsBeforeAsync: 5000,
        toolSummary: 'Inspect workspace',
      }
      const grant = createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({ cwd, appDataDirs: [appDataDir], args }),
      )
      expect(grant, `expected command to be admitted: ${commandLine}`).toBeDefined()
      expect(
        isAgyReadOnlyCommandGrantCurrent({
          grant: grant!,
          trackedToolState: makeTrackedState(args),
          cwd,
          appDataDirs: [appDataDir],
          platform: 'darwin',
        }),
        `expected grant to stay current: ${commandLine}`,
      ).toBe(true)
    }

    // Explicit Cwd (relative subdir and absolute cwd) and IsDaemon: false are accepted.
    const explicitSubArgs = {
      CommandLine: 'cat local.txt',
      Cwd: 'sub',
      IsDaemon: false,
      WaitMsBeforeAsync: 5000,
      NotificationTimeoutSeconds: 15,
    }
    const subGrant = createAgyReadOnlyCommandGrant(
      makePermissionGrantInput({ cwd, appDataDirs: [appDataDir], args: explicitSubArgs }),
    )
    expect(subGrant).toBeDefined()
    expect(
      isAgyReadOnlyCommandGrantCurrent({
        grant: subGrant!,
        trackedToolState: makeTrackedState(explicitSubArgs),
        cwd,
        appDataDirs: [appDataDir],
        platform: 'darwin',
      }),
    ).toBe(true)
  })

  it('rejects Windows platform, payload violations, daemon/unknown keys, and conflicting aliases (R09, R12)', async () => {
    const { cwd, appDataDir } = await makeWorkspaceFixture()

    const winGrant = createAgyReadOnlyCommandGrant(
      makePermissionGrantInput({
        cwd,
        appDataDirs: [appDataDir],
        args: { CommandLine: 'git status' },
        platform: 'win32',
      }),
    )
    expect(winGrant).toBeUndefined()

    const posixGrant = createAgyReadOnlyCommandGrant(
      makePermissionGrantInput({
        cwd,
        appDataDirs: [appDataDir],
        args: { CommandLine: 'git status' },
        platform: 'linux',
      }),
    )
    expect(posixGrant).toBeDefined()
    expect(
      isAgyReadOnlyCommandGrantCurrent({
        grant: posixGrant!,
        trackedToolState: makeTrackedState({ CommandLine: 'git status' }),
        cwd,
        appDataDirs: [appDataDir],
        platform: 'win32',
      }),
    ).toBe(false)

    const badArgPayloads: Array<Record<string, unknown>> = [
      { CommandLine: 'git status', IsDaemon: true },
      { CommandLine: 'git status', Cwd: cwd, cwd },
      { CommandLine: 'git status', UnknownExtraKey: 'x' },
      { CommandLine: 'git status', WaitMsBeforeAsync: Number.NaN },
      { CommandLine: 'git status', NotificationTimeoutSeconds: Number.POSITIVE_INFINITY },
      { CommandLine: 'git status ' + 'a'.repeat(4100) },
      { CommandLine: '' },
    ]
    for (const args of badArgPayloads) {
      expect(
        createAgyReadOnlyCommandGrant(
          makePermissionGrantInput({ cwd, appDataDirs: [appDataDir], args }),
        ),
      ).toBeUndefined()
    }

    // Empty locations: [] and empty content: [] are valid ACP empty evidence;
    // content: null, non-empty/malformed locations, or top-level path keys fail admission cleanly so both frame orders fall back to Ask.
    const emptyLocArgs = { CommandLine: 'git status', WaitMsBeforeAsync: 5000 }
    const emptyLocGrant = createAgyReadOnlyCommandGrant(
      makePermissionGrantInput({
        cwd,
        appDataDirs: [appDataDir],
        args: emptyLocArgs,
        toolCallExtra: { locations: [], content: [] },
      }),
    )
    expect(emptyLocGrant).toBeDefined()
    expect(
      isAgyReadOnlyCommandGrantCurrent({
        grant: emptyLocGrant!,
        trackedToolState: makeTrackedState(emptyLocArgs, { locations: [] }),
        cwd,
        appDataDirs: [appDataDir],
        platform: 'darwin',
      }),
    ).toBe(true)
    expect(
      isAgyReadOnlyCommandGrantCurrent({
        grant: emptyLocGrant!,
        trackedToolState: makeTrackedState(emptyLocArgs, {
          locations: [{ path: join(cwd, 'README.md') }],
        }),
        cwd,
        appDataDirs: [appDataDir],
        platform: 'darwin',
      }),
    ).toBe(false)
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [appDataDir],
          args: emptyLocArgs,
          toolCallExtra: { content: null },
        }),
      ),
    ).toBeUndefined()
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [appDataDir],
          args: emptyLocArgs,
          toolCallExtra: { Path: join(cwd, 'README.md') },
        }),
      ),
    ).toBeUndefined()

    // Non-execute kind, diff content, or non-empty/malformed locations fail closed.
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [appDataDir],
          args: { CommandLine: 'git status' },
          toolCallExtra: { kind: 'edit' },
        }),
      ),
    ).toBeUndefined()
    for (const badLocations of [[{ path: join(cwd, 'README.md') }], null, 'bad']) {
      expect(
        createAgyReadOnlyCommandGrant(
          makePermissionGrantInput({
            cwd,
            appDataDirs: [appDataDir],
            args: { CommandLine: 'git status' },
            toolCallExtra: { locations: badLocations },
          }),
        ),
      ).toBeUndefined()
    }
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [appDataDir],
          args: { CommandLine: 'git status' },
          toolCallExtra: { content: [{ type: 'diff', path: 'README.md' }] },
        }),
      ),
    ).toBeUndefined()
  })

  it('rejects mutating git, unsupported tools, shell metacharacters, expansion, and over-budget chains (R04, R05, R06)', async () => {
    const { cwd, appDataDir } = await makeWorkspaceFixture()
    const rejectedCommands = [
      'git commit -m "x"',
      'git checkout -- README.md',
      'git add README.md',
      'git push',
      'git -c core.pager=sh diff',
      'git --git-dir=/tmp diff',
      'git diff --output=out.txt',
      'git diff --ext-diff',
      'git diff --textconv',
      'git show HEAD:README.md',
      'pnpm test',
      'npm run build',
      'rm -rf src',
      'sed -i "s/a/b/" README.md',
      'find . -name "*.ts"',
      'node -e "console.log(1)"',
      'cat',
      'grep -n "alpha"',
      'git status; id',
      'git status || id',
      'git status &',
      'git diff > out.txt',
      'git diff >> out.txt',
      'cat < README.md',
      'grep -rn "$(id)" src/',
      'grep -rn "`id`" src/',
      'grep -rn "$HOME" src/',
      'grep -rn "foo\\\\$(id)" src/',
      "grep -rn 'foo\\'bar' src/",
      'git status\nid',
      'git status\rid',
      'git status\0',
      'git status\u2028id',
      'ls *.ts',
      'git status && git status && git status && git status && git status && git status && git status && git status && git status',
    ]

    for (const commandLine of rejectedCommands) {
      const grant = createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [appDataDir],
          args: { CommandLine: commandLine },
        }),
      )
      expect(
        grant,
        `expected command to be rejected: ${JSON.stringify(commandLine)}`,
      ).toBeUndefined()
    }
  })

  it('enforces workspace containment, symlink/FIFO rejection, and appDataDirs isolation (R07, R08)', async () => {
    const { root, cwd, appDataDir, outsideFile } = await makeWorkspaceFixture()

    // Outside workspace and traversal paths
    for (const commandLine of [
      'cat ../secret.txt',
      `cat ${outsideFile}`,
      'git diff -- ../secret.txt',
      'ls ..',
    ]) {
      expect(
        createAgyReadOnlyCommandGrant(
          makePermissionGrantInput({
            cwd,
            appDataDirs: [appDataDir],
            args: { CommandLine: commandLine },
          }),
        ),
        `expected outside path to fail: ${commandLine}`,
      ).toBeUndefined()
    }

    // Explicit Cwd outside workspace or pointing to symlink
    const symlinkDir = join(cwd, 'sym-dir')
    await symlink(root, symlinkDir)
    for (const badCwd of [root, symlinkDir, '../app-data']) {
      expect(
        createAgyReadOnlyCommandGrant(
          makePermissionGrantInput({
            cwd,
            appDataDirs: [appDataDir],
            args: { CommandLine: 'git status', Cwd: badCwd },
          }),
        ),
      ).toBeUndefined()
    }

    // Symlink file pointing outside AND symlink file pointing inside cwd are both rejected
    await symlink(outsideFile, join(cwd, 'sym-out.txt'))
    await symlink(join(cwd, 'README.md'), join(cwd, 'sym-in.txt'))
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [appDataDir],
          args: { CommandLine: 'cat sym-out.txt' },
        }),
      ),
    ).toBeUndefined()
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [appDataDir],
          args: { CommandLine: 'cat sym-in.txt' },
        }),
      ),
    ).toBeUndefined()

    // Named FIFO inside cwd rejected so cat/head/grep cannot block or read device files
    const fifoPath = join(cwd, 'pipe.fifo')
    execFileSync('mkfifo', [fifoPath], { stdio: 'ignore' })
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [appDataDir],
          args: { CommandLine: 'cat pipe.fifo' },
        }),
      ),
    ).toBeUndefined()

    // If appDataDir lives inside cwd (e.g., workspace is home dir), recursive search and direct reads are blocked
    const nestedAppData = join(cwd, '.gemini')
    await mkdir(nestedAppData, { recursive: true })
    await writeFile(join(nestedAppData, 'token.txt'), 'secret')
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [nestedAppData],
          args: { CommandLine: 'cat .gemini/token.txt' },
        }),
      ),
    ).toBeUndefined()
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [nestedAppData],
          args: { CommandLine: 'rg token' },
        }),
      ),
    ).toBeUndefined()
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [nestedAppData],
          args: { CommandLine: 'grep -rn token .' },
        }),
      ),
    ).toBeUndefined()
    // Explicit Cwd covering nested appDataDir and recursive git commands over nested appDataDir fail closed
    for (const gitArgs of [
      { CommandLine: 'git status' },
      { CommandLine: 'git status -uall --ignored' },
      { CommandLine: 'git status .' },
      { CommandLine: 'git diff -- .' },
      { CommandLine: 'git log -p' },
      { CommandLine: 'git status', Cwd: '.' },
      { CommandLine: 'git status', Cwd: 'sub' },
    ]) {
      expect(
        createAgyReadOnlyCommandGrant(
          makePermissionGrantInput({
            cwd,
            appDataDirs: [nestedAppData],
            args: gitArgs,
          }),
        ),
        `expected nested appDataDir git command to fail closed: ${JSON.stringify(gitArgs)}`,
      ).toBeUndefined()
    }
    // Subdirectory containing nested appDataDir also fails closed on git diff
    const parentOfNested = join(cwd, 'parent-app')
    const deeperAppData = join(parentOfNested, '.gemini')
    await mkdir(deeperAppData, { recursive: true })
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [deeperAppData],
          args: { CommandLine: 'git diff parent-app' },
        }),
      ),
    ).toBeUndefined()
    // Single-file pathspec outside nested appDataDir still passes!
    expect(
      createAgyReadOnlyCommandGrant(
        makePermissionGrantInput({
          cwd,
          appDataDirs: [nestedAppData],
          args: { CommandLine: 'git diff -- README.md' },
        }),
      ),
    ).toBeDefined()
  })

  it('invalidates grant at canDispatch when late args drift or target file becomes symlink (R12)', async () => {
    const { cwd, appDataDir, outsideFile } = await makeWorkspaceFixture()
    const baseArgs = { CommandLine: 'cat src/a.ts', WaitMsBeforeAsync: 5000 }
    const grant = createAgyReadOnlyCommandGrant(
      makePermissionGrantInput({ cwd, appDataDirs: [appDataDir], args: baseArgs }),
    )
    expect(grant).toBeDefined()

    // Late frame adding a new semantic key (`IsDaemon: true`) changes fullDigest -> invalidated!
    const driftedState = makeTrackedState({ ...baseArgs, IsDaemon: true })
    expect(
      isAgyReadOnlyCommandGrantCurrent({
        grant: grant!,
        trackedToolState: driftedState,
        cwd,
        appDataDirs: [appDataDir],
        platform: 'darwin',
      }),
    ).toBe(false)

    // Late frame flipping argsConflicted / completedEmitted / observedFileEdit -> invalidated!
    expect(
      isAgyReadOnlyCommandGrantCurrent({
        grant: grant!,
        trackedToolState: makeTrackedState(baseArgs, { argsConflicted: true }),
        cwd,
        appDataDirs: [appDataDir],
        platform: 'darwin',
      }),
    ).toBe(false)
    expect(
      isAgyReadOnlyCommandGrantCurrent({
        grant: grant!,
        trackedToolState: makeTrackedState(baseArgs, { observedFileEdit: true }),
        cwd,
        appDataDirs: [appDataDir],
        platform: 'darwin',
      }),
    ).toBe(false)

    // Swapping inspected file to a symlink on disk before canDispatch -> invalidated!
    const targetFile = join(cwd, 'src', 'a.ts')
    await unlink(targetFile)
    await symlink(outsideFile, targetFile)
    expect(
      isAgyReadOnlyCommandGrantCurrent({
        grant: grant!,
        trackedToolState: makeTrackedState(baseArgs),
        cwd,
        appDataDirs: [appDataDir],
        platform: 'darwin',
      }),
    ).toBe(false)
  })
})
