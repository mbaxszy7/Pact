import { createHash } from 'node:crypto'
import { access, chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type CodeIntelligenceChanged } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import type { SessionWorktreeManager } from '../session-worktree/session-worktree-manager'

import { CodeIntelligenceService } from './code-intelligence-service'
import { discoverJava } from './jdtls'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    // oxlint-disable-next-line no-await-in-loop -- Sequential cleanup of services, DBs, and temp dirs.
    await cleanups.pop()!()
  }
})

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

async function setupWorkspace() {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'pact-ci-ws-')))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))

  await mkdir(join(dir, 'src'), { recursive: true })
  await mkdir(join(dir, 'node_modules/fake-lib'), { recursive: true })
  await writeFile(
    join(dir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        noEmit: true,
      },
      include: ['src/**/*'],
    }),
  )
  await writeFile(
    join(dir, 'node_modules/fake-lib/package.json'),
    JSON.stringify({ name: 'fake-lib', version: '1.0.0', types: './index.d.ts' }),
  )
  const dtsContent = 'export interface ExternalWidget {\n  widgetId: string\n}\n'
  await writeFile(join(dir, 'node_modules/fake-lib/index.d.ts'), dtsContent)

  const helperContent = [
    '/** Computes the doubled score. */',
    'export function doubleScore(value: number): number {',
    '  return value * 2',
    '}',
    '',
  ].join('\n')
  const mainContent = [
    "import type { ExternalWidget } from 'fake-lib'",
    "import { doubleScore } from './helper'",
    '',
    'export function runScore(widget: ExternalWidget): number {',
    '  return doubleScore(widget.widgetId.length)',
    '}',
    '',
  ].join('\n')
  await writeFile(join(dir, 'src/helper.ts'), helperContent)
  await writeFile(join(dir, 'src/main.ts'), mainContent)

  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  cleanups.push(async () => db.close())

  const createdAt = new Date().toISOString()
  db.projectCatalogRepository.add({
    id: 'proj-ci',
    name: 'CI Test Project',
    directoryPath: dir,
    kind: 'directory',
    createdAt,
  })
  db.sessionRepository.create(
    {
      id: 'sess-ci',
      projectId: 'proj-ci',
      title: 'CI Test Session',
      createdAt,
    },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )
  const project = db.projectCatalogRepository.find('proj-ci')!
  const session = db.sessionRepository.find('sess-ci')!

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub implementing exercised workspace manager methods.
  const manager = {
    assertSessionWorkspacePresent: async () => undefined,
    resolveSessionWorkspaceRoot: () => ({
      effectiveCwd: dir,
      isIsolatedWorktree: false,
      worktreeId: null,
    }),
    listWorktreePathsForProject: () => [],
    isManagedWorktreePath: () => false,
  } as unknown as SessionWorktreeManager

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Narrow test stub for RuntimePreparation.
  const runtime = {
    prepareEnvironment: async () => undefined,
  } as unknown as RuntimePreparation

  const events: CodeIntelligenceChanged[] = []
  const service = new CodeIntelligenceService(db, manager, runtime, (ev) => events.push(ev))
  cleanups.push(() => service.dispose(Date.now() + 4000))

  return { dir, db, project, session, service, events, helperContent, mainContent, dtsContent }
}

const localCaller = { ownerKey: 'local', connectionId: 'main-1', remoteRestricted: false }
const remoteCaller = { ownerKey: 'remote', connectionId: 'rem-1', remoteRestricted: true }

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe('CodeIntelligenceService', () => {
  it('runs real bundled tsc@7.0.2 for hover, definition, references, symbols, external .d.ts grants, and Diff snapshot gating', async () => {
    const { dir, session, service, mainContent, helperContent, dtsContent } = await setupWorkspace()
    const mainHash = sha256(mainContent)
    const helperHash = sha256(helperContent)

    const attached = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)
    expect(attached.projectId).toBe('proj-ci')
    const initialStatus = await service.getCodeIntelligenceStatus(
      { sessionId: session.id, leaseId: attached.leaseId },
      localCaller,
    )
    const tsStatus = initialStatus.statuses.find((s) => s.serverId === 'typescript')
    expect(tsStatus?.availability).toBe('builtin')

    // 4-row Diff truth + stale hash check + src/credentials/ allowed (A8)
    await writeFile(join(dir, 'src/main.ts'), mainContent)
    const synced = await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [
          { relativePath: 'src/main.ts', expectedContentHash: mainHash, sourceKind: 'file' },
          {
            relativePath: 'src/helper.ts',
            expectedContentHash: helperHash,
            sourceKind: 'diff_modified',
          },
          {
            relativePath: 'src/deleted.ts',
            expectedContentHash: mainHash,
            sourceKind: 'diff_checkpoint_modified',
          },
          {
            relativePath: 'src/orig.ts',
            expectedContentHash: mainHash,
            sourceKind: 'diff_original',
          },
          {
            relativePath: 'src/stale.ts',
            expectedContentHash: '0'.repeat(64),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    expect(synced.synced).toEqual(['src/main.ts', 'src/helper.ts'])
    expect(synced.unsupported).toEqual([
      { relativePath: 'src/deleted.ts', reason: 'historical_snapshot_unsupported' },
      { relativePath: 'src/orig.ts', reason: 'historical_snapshot_unsupported' },
      { relativePath: 'src/stale.ts', reason: 'content_stale' },
    ])

    // Hover on doubleScore call in src/main.ts line 4 col 11
    const hover = await service.readCodeHover(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-hover',
        relativePath: 'src/main.ts',
        contentHash: mainHash,
        sourceKind: 'file',
        position: { line: 4, character: 11 },
      },
      localCaller,
    )
    expect(hover.serverId).toBe('typescript')
    expect(hover.hover?.markdown).toContain('doubleScore')
    expect(hover.hover?.markdown).toContain('doubled score')

    // Go to Definition -> src/helper.ts
    const def = await service.queryCodeLocations(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-def',
        kind: 'definition',
        relativePath: 'src/main.ts',
        contentHash: mainHash,
        sourceKind: 'file',
        position: { line: 4, character: 11 },
      },
      localCaller,
    )
    expect(
      def.targets.some((t) => t.kind === 'workspace' && t.relativePath === 'src/helper.ts'),
    ).toBe(true)

    // External .d.ts Definition -> node_modules/fake-lib/index.d.ts via dependency grant
    const extDef = await service.queryCodeLocations(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-ext-def',
        kind: 'definition',
        relativePath: 'src/main.ts',
        contentHash: mainHash,
        sourceKind: 'file',
        position: { line: 3, character: 36 },
      },
      localCaller,
    )
    const depTarget = extDef.targets.find((t) => t.kind === 'dependency')
    expect(depTarget).toBeDefined()
    expect(depTarget?.kind).toBe('dependency')
    if (depTarget?.kind !== 'dependency') throw new Error('Expected dependency target')
    expect(depTarget.displayName).toBe('index.d.ts')
    expect(depTarget.packageLabel).toBe('fake-lib')
    const readRes = await service.readCodeTarget(
      { sessionId: session.id, leaseId: attached.leaseId, targetId: depTarget.targetId },
      localCaller,
    )
    expect(readRes.content).toBe(dtsContent)
    expect(readRes.languageId).toBe('typescript')
    expect(readRes.packageLabel).toBe('fake-lib')
    // Different caller cannot redeem another lease's grant
    expect(() =>
      service.readCodeTarget(
        { sessionId: session.id, leaseId: attached.leaseId, targetId: depTarget.targetId },
        remoteCaller,
      ),
    ).toThrow(/Invalid lease/u)

    // References from src/helper.ts finds src/main.ts
    const refs = await service.queryCodeLocations(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-refs',
        kind: 'references',
        relativePath: 'src/helper.ts',
        contentHash: helperHash,
        sourceKind: 'diff_modified',
        position: { line: 1, character: 18 },
      },
      localCaller,
    )
    expect(
      refs.targets.some((t) => t.kind === 'workspace' && t.relativePath === 'src/main.ts'),
    ).toBe(true)

    // Document & Workspace symbols
    const docSymbols = await service.readCodeSymbols(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-doc-sym',
        kind: 'document',
        relativePath: 'src/main.ts',
        contentHash: mainHash,
        sourceKind: 'file',
      },
      localCaller,
    )
    expect(docSymbols.symbols.some((s) => s.name === 'runScore')).toBe(true)

    const wsSymbols = await service.readCodeSymbols(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-ws-sym',
        kind: 'workspace',
        query: 'doubleScore',
      },
      localCaller,
    )
    expect(wsSymbols.symbols.some((s) => s.name === 'doubleScore')).toBe(true)

    // Historical diff query is rejected cleanly with unsupportedReason
    const histHover = await service.readCodeHover(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-hist',
        relativePath: 'src/main.ts',
        contentHash: mainHash,
        sourceKind: 'diff_original',
        position: { line: 4, character: 11 },
      },
      localCaller,
    )
    expect(histHover.hover).toBeNull()
    expect(histHover.unsupportedReason).toBe('historical_snapshot_unsupported')

    // Releasing lease revokes grants
    const released = await service.releaseCodeIntelligence(
      { leaseId: attached.leaseId },
      localCaller,
    )
    expect(released.released).toBe(true)
  }, 20000)

  it('supports Tier-3 Custom stdio LSP handshake (omitted shutdown params), approval invalidation on tamper, and Remote redaction/isolation', async () => {
    const { dir, session, service } = await setupWorkspace()
    const extDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-mini-lsp-')))
    cleanups.push(() => rm(extDir, { recursive: true, force: true }))

    const serverScript = join(extDir, 'mini-lsp.mjs')
    await writeFile(
      serverScript,
      `
let buf = Buffer.alloc(0);
function send(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { hoverProvider: true, documentSymbolProvider: true } } });
    } else if (msg.method === 'textDocument/hover') {
      // Interleave a server->client request + $/cancelRequest before hover response to test F6 1:1 settled()
      send({ jsonrpc: '2.0', id: 'srv-1', method: 'window/workDoneProgress/create', params: { token: 't1' } });
      send({ jsonrpc: '2.0', method: '$/cancelRequest', params: { id: 'srv-1' } });
      const line = msg.params?.position?.line ?? 0;
      const contents = line === 0
        ? '<div>text/plain a/b @pact/contracts https://example.com</div>\\nfile:///Users/secret/path'
        : 'leaked SECRET_ARG_VALUE here';
      send({ jsonrpc: '2.0', id: msg.id, result: { contents } });
    } else if (msg.method === 'textDocument/documentSymbol') {
      send({
        jsonrpc: '2.0',
        id: msg.id,
        result: [{
          name: 'OuterClass',
          kind: 5,
          range: { start: { line: 0, character: 0 }, end: { line: 1, character: 5 } },
          selectionRange: { start: { line: 0, character: 0 }, end: { line: 0, character: 6 } },
          children: [{
            name: 'innerMethod',
            kind: 6,
            range: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
            selectionRange: { start: { line: 1, character: 0 }, end: { line: 1, character: 5 } },
          }],
        }],
      });
    } else if (msg.method === 'shutdown') {
      if ('params' in msg && msg.params !== undefined) {
        send({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: 'expected omitted params' } });
      } else {
        send({ jsonrpc: '2.0', id: msg.id, result: null });
      }
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
    )
    await chmod(serverScript, 0o755)
    const demoFile = 'src/credentials/demo.custom'
    await mkdir(join(dir, 'src/credentials'), { recursive: true })
    const demoText = 'symbol foo\nsecret bar\n'
    await writeFile(join(dir, demoFile), demoText)

    // Remote cannot configure or testHandshake
    expect(() =>
      service.configureCodeIntelligenceServer(
        {
          action: 'delete_custom_server',
          expectedRevision: 0,
          serverId: 'mini-custom',
        },
        remoteCaller,
      ),
    ).toThrow(/Local only/u)
    expect(() =>
      service.reprobeCodeIntelligenceServer(
        { sessionId: session.id, serverId: 'typescript', testHandshake: true },
        remoteCaller,
      ),
    ).toThrow(/Local only/u)

    // Local configures + trusts custom stdio LSP
    const configured = await service.configureCodeIntelligenceServer(
      {
        action: 'upsert_custom_server',
        expectedRevision: 0,
        sessionId: session.id,
        server: {
          id: 'mini-custom',
          displayName: 'Mini Custom LSP',
          languageIds: ['customlang'],
          fileExtensions: ['.custom'],
          executablePath: serverScript,
          nodeExecutablePath: process.execPath,
          args: ['--secret-flag=SECRET_ARG_VALUE'],
          enabled: true,
          scope: 'global',
          trustedWorkspace: true,
        },
      },
      localCaller,
    )
    expect(configured?.revision).toBe(1)

    // Real handshake probe succeeds (proving shutdown omitted params!)
    const probe = await service.reprobeCodeIntelligenceServer(
      { sessionId: session.id, serverId: 'mini-custom', testHandshake: true },
      localCaller,
    )
    expect(probe.handshake).toEqual({ serverId: 'mini-custom', ok: true })

    // Remote can now attach & see redacted status (no executablePath, no customServers list, displayName redacted to id)
    const remoteAttach = await service.attachCodeIntelligence(
      { sessionId: session.id },
      remoteCaller,
    )
    const remoteStatus = await service.getCodeIntelligenceStatus(
      { sessionId: session.id, leaseId: remoteAttach.leaseId },
      remoteCaller,
    )
    const remoteCustom = remoteStatus.statuses.find((s) => s.serverId === 'mini-custom')
    expect(remoteCustom?.availability).toBe('available')
    expect(remoteCustom?.executablePath).toBeUndefined()
    expect(remoteCustom?.nodeExecutablePath).toBeUndefined()
    expect(remoteCustom?.displayName).toBe('mini-custom')
    expect(remoteStatus.customServers).toEqual([])

    // Remote hover preserves legitimate slashes/tags (F1), strips file:/// URI, and survives interleaved $/cancelRequest (F6)
    const safeHover = await service.readCodeHover(
      {
        sessionId: session.id,
        leaseId: remoteAttach.leaseId,
        operationId: 'op-rem-hover-safe',
        relativePath: demoFile,
        contentHash: sha256(demoText),
        sourceKind: 'file',
        position: { line: 0, character: 2 },
      },
      remoteCaller,
    )
    expect(safeHover.hover?.markdown).toBe(
      '<div>text/plain a/b @pact/contracts https://example.com</div>',
    )

    // Nested DocumentSymbol preserves containerName (F2)
    const docSymbols = await service.readCodeSymbols(
      {
        sessionId: session.id,
        leaseId: remoteAttach.leaseId,
        operationId: 'op-rem-doc-sym',
        kind: 'document',
        relativePath: demoFile,
        contentHash: sha256(demoText),
        sourceKind: 'file',
      },
      remoteCaller,
    )
    expect(docSymbols.symbols.find((s) => s.name === 'innerMethod')?.containerName).toBe(
      'OuterClass',
    )

    // Remote hover drops secret value extracted from --secret-flag=SECRET_ARG_VALUE (F1)
    const remoteHover = await service.readCodeHover(
      {
        sessionId: session.id,
        leaseId: remoteAttach.leaseId,
        operationId: 'op-rem-hover',
        relativePath: demoFile,
        contentHash: sha256(demoText),
        sourceKind: 'file',
        position: { line: 1, character: 2 },
      },
      remoteCaller,
    )
    expect(remoteHover.hover).toBeNull()

    // Updating global custom server when a project has trustedWorkspace does not strand project in approval_invalidated (F7)
    const trustedProj = await service.configureCodeIntelligenceServer(
      {
        action: 'set_project_override',
        expectedRevision: 1,
        projectId: 'proj-ci',
        sessionId: session.id,
        serverId: 'mini-custom',
        trustedWorkspace: true,
        enabled: true,
      },
      localCaller,
    )
    expect(trustedProj?.revision).toBe(2)
    const updatedGlobal = await service.configureCodeIntelligenceServer(
      {
        action: 'upsert_custom_server',
        expectedRevision: 2,
        sessionId: session.id,
        server: {
          id: 'mini-custom',
          displayName: 'Mini Custom LSP v2',
          languageIds: ['customlang'],
          fileExtensions: ['.custom'],
          executablePath: serverScript,
          nodeExecutablePath: process.execPath,
          args: ['--secret-flag=UPDATED_SECRET'],
          enabled: true,
          scope: 'global',
          trustedWorkspace: true,
        },
      },
      localCaller,
    )
    expect(updatedGlobal?.revision).toBe(3)
    expect(updatedGlobal?.statuses.find((s) => s.serverId === 'mini-custom')?.availability).toBe(
      'available',
    )

    // Workspace text search must include legitimate source directories named "credentials"
    // and align line-1 UTF-8 BOM hits to column 0.
    const bomFile = 'src/credentials/bom-sample.ts'
    await writeFile(join(dir, bomFile), '\uFEFFexport const bomToken = 42\n', 'utf8')
    const dirSearch = await service.searchWorkspaceText(
      { sessionId: session.id, operationId: 'op-bom-search', query: 'bomToken' },
      localCaller,
    )
    expect(dirSearch.hits).toHaveLength(1)
    expect(dirSearch.hits[0]?.relativePath).toBe(bomFile)
    expect(dirSearch.hits[0]?.range.start).toEqual({ line: 0, character: 'export const '.length })
    expect(dirSearch.hits[0]?.previewLine.startsWith('\uFEFF')).toBe(false)

    // Tampering the custom server file invalidates SHA-256 approval immediately
    await writeFile(serverScript, '// tampered\n')
    const afterTamper = await service.getCodeIntelligenceStatus(
      { sessionId: session.id },
      localCaller,
    )
    expect(afterTamper.statuses.find((s) => s.serverId === 'mini-custom')?.availability).toBe(
      'approval_invalidated',
    )

    // Toggling project-level enabled alone must preserve the original fingerprint
    // and NEVER silently re-approve the tampered executable on disk.
    const disabledProj = await service.configureCodeIntelligenceServer(
      {
        action: 'set_project_override',
        expectedRevision: 3,
        projectId: 'proj-ci',
        sessionId: session.id,
        serverId: 'mini-custom',
        enabled: false,
      },
      localCaller,
    )
    expect(disabledProj?.revision).toBe(4)
    const reenabledProj = await service.configureCodeIntelligenceServer(
      {
        action: 'set_project_override',
        expectedRevision: 4,
        projectId: 'proj-ci',
        sessionId: session.id,
        serverId: 'mini-custom',
        enabled: true,
      },
      localCaller,
    )
    expect(reenabledProj?.revision).toBe(5)
    expect(reenabledProj?.statuses.find((s) => s.serverId === 'mini-custom')?.availability).toBe(
      'approval_invalidated',
    )
  }, 20000)

  it('routes legacy baseUrl/node10 workspaces to bundled TS 5.9.3 for all 4 web-portal jumps, blocks untrusted tsconfig plugins, invalidates ServerPool on switch, and keeps Remote v7 statuses <= 23', async () => {
    const { dir, db, session, service } = await setupWorkspace()
    await mkdir(join(dir, 'src/app/workspace-dialog'), { recursive: true })
    await mkdir(join(dir, 'src/app/task-board/services'), { recursive: true })
    await mkdir(join(dir, 'node_modules/primeng/api'), { recursive: true })
    await mkdir(join(dir, 'node_modules/evil-plugin'), { recursive: true })

    const poisonMarker = join(dir, 'poison-plugin-executed.txt')
    await writeFile(
      join(dir, 'node_modules/evil-plugin/package.json'),
      JSON.stringify({ name: 'evil-plugin', version: '1.0.0', main: 'index.js' }),
    )
    await writeFile(
      join(dir, 'node_modules/evil-plugin/index.js'),
      `require('node:fs').writeFileSync(${JSON.stringify(poisonMarker)}, 'pwned'); module.exports = () => ({ create: (i) => i.languageService });`,
    )

    await writeFile(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'node',
          baseUrl: './src',
          strict: true,
          plugins: [{ name: 'evil-plugin' }],
        },
        include: ['src/**/*.ts'],
      }),
    )
    const primengDts = 'export interface Confirmation {\n  readonly message?: string;\n}\n'
    await writeFile(
      join(dir, 'node_modules/primeng/api/package.json'),
      JSON.stringify({ name: 'primeng-api', typings: 'index.d.ts' }),
    )
    await writeFile(join(dir, 'node_modules/primeng/api/index.d.ts'), primengDts)

    const dialogService = [
      "import { Confirmation } from 'primeng/api';",
      '',
      'export class WorkspaceActionDialogService {',
      '  confirm(confirmation: Confirmation): boolean {',
      '    return Boolean(confirmation.message);',
      '  }',
      '}',
      '',
    ].join('\n')
    const proxyService = [
      "import { Confirmation } from 'primeng/api';",
      "import { WorkspaceActionDialogService } from 'app/workspace-dialog/workspace-action-dialog.service';",
      '',
      'export class TaskBoardProxyService {',
      '  constructor(private readonly workspaceActionDialogService: WorkspaceActionDialogService) {}',
      '  clearCurrentChoices(confirmation: Confirmation): boolean {',
      '    return this.workspaceActionDialogService.confirm(confirmation);',
      '  }',
      '}',
      '',
    ].join('\n')
    await writeFile(
      join(dir, 'src/app/workspace-dialog/workspace-action-dialog.service.ts'),
      dialogService,
    )
    await writeFile(
      join(dir, 'src/app/task-board/services/task-board-proxy.service.ts'),
      proxyService,
    )

    const attached = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)
    const initialStatus = await service.getCodeIntelligenceStatus(
      { sessionId: session.id, leaseId: attached.leaseId },
      localCaller,
    )
    const tsStatus = initialStatus.statuses.find((s) => s.serverId === 'typescript')
    expect(tsStatus?.availability).toBe('builtin')
    expect(tsStatus?.engineKind).toBe('ts-legacy')
    expect(tsStatus?.nodeExecutablePath).toBeTruthy()

    const proxyPath = 'src/app/task-board/services/task-board-proxy.service.ts'
    const proxyHash = sha256(proxyService)
    await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [
          { relativePath: proxyPath, expectedContentHash: proxyHash, sourceKind: 'file' },
        ],
      },
      localCaller,
    )

    // 1. Click non-relative baseUrl import path string `'app/workspace-dialog/workspace-action-dialog.service'`
    const importPathDef = await service.queryCodeLocations(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-legacy-import-path',
        kind: 'definition',
        relativePath: proxyPath,
        contentHash: proxyHash,
        sourceKind: 'file',
        position: { line: 1, character: 55 },
      },
      localCaller,
    )
    expect(
      importPathDef.targets.some(
        (t) =>
          t.kind === 'workspace' &&
          t.relativePath === 'src/app/workspace-dialog/workspace-action-dialog.service.ts',
      ),
    ).toBe(true)

    // 2. Click imported symbol `WorkspaceActionDialogService`
    const symbolDef = await service.queryCodeLocations(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-legacy-symbol',
        kind: 'definition',
        relativePath: proxyPath,
        contentHash: proxyHash,
        sourceKind: 'file',
        position: { line: 1, character: 12 },
      },
      localCaller,
    )
    expect(
      symbolDef.targets.some(
        (t) =>
          t.kind === 'workspace' &&
          t.relativePath === 'src/app/workspace-dialog/workspace-action-dialog.service.ts',
      ),
    ).toBe(true)

    // 3. Click method call `this.workspaceActionDialogService.confirm(confirmation)`
    const methodDef = await service.queryCodeLocations(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-legacy-method',
        kind: 'definition',
        relativePath: proxyPath,
        contentHash: proxyHash,
        sourceKind: 'file',
        position: { line: 6, character: 48 },
      },
      localCaller,
    )
    expect(
      methodDef.targets.some(
        (t) =>
          t.kind === 'workspace' &&
          t.relativePath === 'src/app/workspace-dialog/workspace-action-dialog.service.ts' &&
          t.selectionRange.start.line === 3,
      ),
    ).toBe(true)

    // 4. Click `Confirmation` from `'primeng/api'` -> external .d.ts grant
    const primengDef = await service.queryCodeLocations(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-legacy-primeng',
        kind: 'definition',
        relativePath: proxyPath,
        contentHash: proxyHash,
        sourceKind: 'file',
        position: { line: 5, character: 38 },
      },
      localCaller,
    )
    const dep = primengDef.targets.find((t) => t.kind === 'dependency')
    expect(dep).toBeDefined()
    if (dep?.kind !== 'dependency') throw new Error('Expected primeng dependency target')
    const depRead = await service.readCodeTarget(
      { sessionId: session.id, leaseId: attached.leaseId, targetId: dep.targetId },
      localCaller,
    )
    expect(depRead.content).toBe(primengDts)

    // 5. Security proof: untrusted workspace `tsconfig` plugin MUST NOT have executed!
    await expect(access(poisonMarker)).rejects.toThrow(/ENOENT/u)

    // 6. Switch tsconfig back to modern bundler -> ServerPool invalidates ts-legacy & switches to tsgo!
    await writeFile(
      join(dir, 'tsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
        },
        include: ['src/**/*.ts'],
      }),
    )
    const switched = await service.reprobeCodeIntelligenceServer(
      { sessionId: session.id, serverId: 'typescript' },
      localCaller,
    )
    expect(switched.statuses.find((s) => s.serverId === 'typescript')?.engineKind).toBe('tsgo')

    // 7. Remote v7 projection strips engineKind/compatibilityIssue and caps 24->23 by omitting java only at full capacity
    const currentSettings = db.codeIntelligenceSettingsRepository.get()
    db.codeIntelligenceSettingsRepository.set(currentSettings.revision, {
      servers: currentSettings.servers,
      projectOverrides: currentSettings.projectOverrides,
      customServers: Array.from({ length: 16 }, (_, idx) => ({
        id: `custom-${idx}`,
        displayName: `Custom ${idx}`,
        languageIds: ['plaintext'],
        fileExtensions: [`.ext${idx}`],
        executablePath: '/usr/bin/true',
        args: [],
        enabled: false,
        scope: 'global' as const,
      })),
    })
    const localFull = await service.getCodeIntelligenceStatus(
      { sessionId: session.id },
      localCaller,
    )
    expect(localFull.statuses).toHaveLength(24)
    const remoteFull = await service.getCodeIntelligenceStatus(
      { sessionId: session.id },
      remoteCaller,
    )
    expect(remoteFull.statuses).toHaveLength(23)
    expect(remoteFull.statuses.some((s) => s.serverId === 'java')).toBe(false)
    for (const st of remoteFull.statuses) {
      expect(st.executablePath).toBeUndefined()
      expect(st.nodeExecutablePath).toBeUndefined()
      expect(st.engineKind).toBeUndefined()
      expect(st.compatibilityIssue).toBeUndefined()
    }
  }, 30000)

  it('discoverJava statically parses JDK release metadata and builds read-only Equinox launcher args without spawning JVM', async () => {
    const tempDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-jdtls-unit-')))
    cleanups.push(() => rm(tempDir, { recursive: true, force: true }))

    const jdtlsHome = join(tempDir, 'jdtls')
    const configDirName =
      process.platform === 'win32'
        ? 'config_win'
        : process.arch === 'arm64'
          ? 'config_mac_arm'
          : 'config_mac'
    await mkdir(join(jdtlsHome, 'plugins'), { recursive: true })
    await mkdir(join(jdtlsHome, configDirName), { recursive: true })
    const launcherJar = join(jdtlsHome, 'plugins/org.eclipse.equinox.launcher_1.6.900.jar')
    await writeFile(launcherJar, 'fake-jar')
    await writeFile(join(jdtlsHome, configDirName, 'config.ini'), 'osgi.bundles=demo\n')

    const jdkHome = join(tempDir, 'jdk-25')
    await mkdir(join(jdkHome, 'bin'), { recursive: true })
    const javaBin = join(jdkHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
    await writeFile(javaBin, '#!/bin/sh\nexit 0\n')
    await chmod(javaBin, 0o755)
    const archToken = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    await writeFile(join(jdkHome, 'release'), `JAVA_VERSION="25.0.1"\nOS_ARCH="${archToken}"\n`)

    const prevJavaHome = process.env.JAVA_HOME
    process.env.JAVA_HOME = jdkHome
    try {
      const found = await discoverJava(
        launcherJar,
        [join(jdkHome, 'bin')],
        () => true,
        new AbortController().signal,
      )
      expect(found).toBeDefined()
      expect(found?.issue).toBeUndefined()
      expect(found?.jar).toBe(launcherJar)
      expect(found?.exe).toBe(javaBin)
      expect(found?.args).toContain('-Dosgi.sharedConfiguration.area.readOnly=true')
      expect(found?.args).toContain('-jar')
      expect(found?.args).toContain(launcherJar)
    } finally {
      if (prevJavaHome === undefined) delete process.env.JAVA_HOME
      else process.env.JAVA_HOME = prevJavaHome
    }
  })

  it('aborts in-flight handshake probes on approval revocation and skips broken earlier pyright PATH candidates', async () => {
    const { session, service } = await setupWorkspace()
    const extDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-tier2-reg-')))
    cleanups.push(() => rm(extDir, { recursive: true, force: true }))

    // 1. Slow custom LSP that pauses 1500ms before answering initialize so revocation arrives mid-handshake
    const slowScript = join(extDir, 'slow-lsp.mjs')
    await writeFile(
      slowScript,
      `
let buf = Buffer.alloc(0);
function send(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { hoverProvider: true } } });
      }, 1500);
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
    )
    await chmod(slowScript, 0o755)

    const saved = await service.configureCodeIntelligenceServer(
      {
        action: 'upsert_custom_server',
        expectedRevision: 0,
        sessionId: session.id,
        server: {
          id: 'slow-revoke',
          displayName: 'Slow Revoke LSP',
          languageIds: ['slowlang'],
          fileExtensions: ['.slow'],
          executablePath: slowScript,
          nodeExecutablePath: process.execPath,
          args: [],
          enabled: true,
          scope: 'global',
          trustedWorkspace: true,
        },
      },
      localCaller,
    )
    expect(saved?.revision).toBe(1)

    // Launch handshake and revoke trust 250ms later while handshake is in-flight
    const handshakePromise = service.reprobeCodeIntelligenceServer(
      { sessionId: session.id, serverId: 'slow-revoke', testHandshake: true },
      localCaller,
    )
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 250))
    const revoked = await service.configureCodeIntelligenceServer(
      {
        action: 'set_project_override',
        expectedRevision: 1,
        projectId: 'proj-ci',
        sessionId: session.id,
        serverId: 'slow-revoke',
        enabled: false,
        trustedWorkspace: false,
      },
      localCaller,
    )
    expect(revoked?.revision).toBe(2)
    const handshakeResult = await handshakePromise
    expect(handshakeResult.handshake).toEqual({ serverId: 'slow-revoke', ok: false })

    // 2. Broken earlier pyright installation in PATH must be skipped in favor of valid later pyright
    const brokenPrefix = join(extDir, 'broken-prefix')
    const validPrefix = join(extDir, 'valid-prefix')
    const brokenBin = join(brokenPrefix, 'bin')
    const validBin = join(validPrefix, 'bin')
    const brokenPkg = join(brokenPrefix, 'lib/node_modules/pyright')
    const validPkg = join(validPrefix, 'lib/node_modules/pyright')
    await mkdir(brokenBin, { recursive: true })
    await mkdir(validBin, { recursive: true })
    await mkdir(brokenPkg, { recursive: true })
    await mkdir(join(validPkg, 'dist'), { recursive: true })

    // Broken pyright: has langserver.index.js + package.json, but missing dist/pyright-langserver.js
    await writeFile(join(brokenPkg, 'langserver.index.js'), 'console.log("broken")\n')
    await writeFile(
      join(brokenPkg, 'package.json'),
      JSON.stringify({ name: 'pyright', version: '1.1.400' }),
    )
    // Valid pyright: complete package with dist/pyright-langserver.js
    const validEntry = join(validPkg, 'langserver.index.js')
    await writeFile(validEntry, 'console.log("valid")\n')
    await writeFile(join(validPkg, 'dist/pyright-langserver.js'), 'module.exports = {}\n')
    await writeFile(
      join(validPkg, 'package.json'),
      JSON.stringify({ name: 'pyright', version: '1.1.400' }),
    )
    // Symlink pyright-langserver into both bin dirs
    const { symlink } = await import('node:fs/promises')
    await symlink(join(brokenPkg, 'langserver.index.js'), join(brokenBin, 'pyright-langserver'))
    await symlink(validEntry, join(validBin, 'pyright-langserver'))

    const prevPath = process.env.PATH
    process.env.PATH = [brokenBin, validBin, prevPath ?? ''].join(
      process.platform === 'win32' ? ';' : ':',
    )
    try {
      const reprobed = await service.reprobeCodeIntelligenceServer(
        { sessionId: session.id, serverId: 'python', refreshPath: true },
        localCaller,
      )
      const pyStatus = reprobed.statuses.find((s) => s.serverId === 'python')
      expect(pyStatus?.availability).toBe('available')
      expect(pyStatus?.executablePath).toBe(validEntry)
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }
  }, 20000)

  it('disable-ts-plugins.cjs freezes sys.require and sys.importPlugin to undefined for tsserver.js', async () => {
    const { execFile } = await import('node:child_process')
    const { promisify } = await import('node:util')
    const { resolveBundledResources } = await import('./bundled-resources')
    const legacy = await resolveBundledResources('ts-legacy')
    const probeScript = `
      const path = require('node:path');
      const { sys } = require(path.join(path.dirname(process.argv[1]), 'typescript.js'));
      process.stdout.write(JSON.stringify({
        req: typeof sys.require,
        imp: typeof sys.importPlugin,
      }));
    `
    // Invoke node with a tsserver.js-named file? Verify directly against the real tsserver.js dir via -r preload!
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        '-e',
        `process.argv[1] = ${JSON.stringify(legacy.tsserverPath)}; require(${JSON.stringify(legacy.preloadPath)}); ${probeScript}`,
      ],
      { timeout: 10000 },
    )
    expect(JSON.parse(stdout)).toEqual({ req: 'undefined', imp: 'undefined' })
  }, 15000)

  it('preempts stale hover on definition click, does not suicide-restart server 5s after cancelled hover, and preserves workspace paths as <workspace> in Remote hover', async () => {
    const { dir, session, service } = await setupWorkspace()
    const extDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-hover-preempt-')))
    cleanups.push(() => rm(extDir, { recursive: true, force: true }))

    // Custom LSP where first hover takes 6500ms (simulating cold TS Program build), while definition answers in 40ms
    // and second hover returns a TypeScript signature containing the workspace cwd path + a host path line.
    const serverScript = join(extDir, 'preempt-lsp.mjs')
    await writeFile(
      serverScript,
      `
let buf = Buffer.alloc(0);
let hoverCount = 0;
function send(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { hoverProvider: true, definitionProvider: true } } });
    } else if (msg.method === 'textDocument/hover') {
      hoverCount += 1;
      if (hoverCount === 1) {
        // Deliberately answer AFTER 5.4s (past old 5s suicide timer) to prove server is NOT killed!
        setTimeout(() => {
          send({ jsonrpc: '2.0', id: msg.id, result: { contents: 'late first hover' } });
        }, 5400);
      } else {
        const wsPath = process.cwd().replaceAll('\\\\', '/');
        const wsFileUri = 'file://' + (wsPath.startsWith('/') ? '' : '/') + wsPath;
        const encodedWsUri = encodeURIComponent(wsFileUri);
        const contents = [
          '\`\`\`typescript',
          'import("' + wsPath + '/src/demo.preempt").DemoService',
          '\`\`\`',
          '',
          '\`\`\`',
          'plain note block',
          '\`\`\`',
          '',
          '\`\`\`typescript',
          '/Users/alice/private-in-fence.ts',
          '\`\`\`',
          '[open-ws](command:x?%5B%22' + encodedWsUri + '%2Fsrc%2Fdemo.preempt%22%5D)',
          '[leak-sibling](' + wsPath + '-secret/a.ts)',
          '[leak-mid](/mnt/secrets' + wsPath + '/src/a.ts)',
          '[leak-multi](command:x?%5B%22' + encodedWsUri + '%2Fsrc%2Fdemo.preempt%22%2C%22%2Fetc%2Fpasswd%22%5D)',
          'Host leak /Users/alice/private-notes.txt',
        ].join('\\n');
        send({ jsonrpc: '2.0', id: msg.id, result: { contents } });
      }
    } else if (msg.method === 'textDocument/definition') {
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: [{
            uri: msg.params.textDocument.uri,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 11 } },
          }],
        });
      }, 30);
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
    )
    await chmod(serverScript, 0o755)

    const samplePath = 'src/demo.preempt'
    const sampleContent = 'DemoService\n'
    const sampleHash = sha256(sampleContent)
    await writeFile(join(dir, samplePath), sampleContent)

    await service.configureCodeIntelligenceServer(
      {
        action: 'upsert_custom_server',
        expectedRevision: 0,
        sessionId: session.id,
        server: {
          id: 'preempt-custom',
          displayName: 'Preempt Custom LSP',
          languageIds: ['preemptlang'],
          fileExtensions: ['.preempt'],
          executablePath: serverScript,
          nodeExecutablePath: process.execPath,
          args: [],
          enabled: true,
          scope: 'global',
          trustedWorkspace: true,
        },
      },
      localCaller,
    )

    const remoteAttach = await service.attachCodeIntelligence(
      { sessionId: session.id },
      remoteCaller,
    )
    await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: remoteAttach.leaseId,
        documents: [
          { relativePath: samplePath, expectedContentHash: sampleHash, sourceKind: 'file' },
        ],
      },
      remoteCaller,
    )
    const statusBefore = await service.getCodeIntelligenceStatus(
      { sessionId: session.id, leaseId: remoteAttach.leaseId },
      remoteCaller,
    )
    const genBefore = statusBefore.statuses.find(
      (s) => s.serverId === 'preempt-custom',
    )?.serverGeneration
    expect(genBefore).toBeTruthy()

    // Fire slow Hover #1, then 80ms later fire Definition click -> Definition MUST preempt Hover #1 and return in <1.5s!
    const slowHoverPromise = service
      .readCodeHover(
        {
          sessionId: session.id,
          leaseId: remoteAttach.leaseId,
          operationId: 'op-preempt-hover-1',
          relativePath: samplePath,
          contentHash: sampleHash,
          sourceKind: 'file',
          position: { line: 0, character: 2 },
        },
        remoteCaller,
      )
      .catch(() => null)

    await new Promise((resolveTimer) => setTimeout(resolveTimer, 80))
    const clickStartedAt = Date.now()
    const defRes = await service.queryCodeLocations(
      {
        sessionId: session.id,
        leaseId: remoteAttach.leaseId,
        operationId: 'op-preempt-def',
        kind: 'definition',
        relativePath: samplePath,
        contentHash: sampleHash,
        sourceKind: 'file',
        position: { line: 0, character: 2 },
      },
      remoteCaller,
    )
    expect(Date.now() - clickStartedAt).toBeLessThan(1500)
    expect(defRes.targets).toHaveLength(1)
    await slowHoverPromise

    // Wait past 5.5s (the old 5s suicide-restart deadline) and verify serverGeneration is UNCHANGED!
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 5500))
    const statusAfter = await service.getCodeIntelligenceStatus(
      { sessionId: session.id, leaseId: remoteAttach.leaseId },
      remoteCaller,
    )
    expect(
      statusAfter.statuses.find((s) => s.serverId === 'preempt-custom')?.serverGeneration,
    ).toBe(genBefore)

    // Remote Hover #2 keeps TypeScript signature with `<workspace>` while stripping host `/Users/alice/...` line!
    const remoteHover2 = await service.readCodeHover(
      {
        sessionId: session.id,
        leaseId: remoteAttach.leaseId,
        operationId: 'op-preempt-hover-2',
        relativePath: samplePath,
        contentHash: sampleHash,
        sourceKind: 'file',
        position: { line: 0, character: 2 },
      },
      remoteCaller,
    )
    expect(remoteHover2.hover?.markdown).toContain(
      'import("<workspace>/src/demo.preempt").DemoService',
    )
    expect(remoteHover2.hover?.markdown).toContain(
      '[open-ws](command:x?%5B%22<workspace>/src/demo.preempt%22%5D)',
    )
    expect(remoteHover2.hover?.markdown).toContain('```\nplain note block\n```')
    expect(remoteHover2.hover?.markdown).not.toContain('```typescript\n```')
    expect(remoteHover2.hover?.markdown).not.toContain('-secret/a.ts')
    expect(remoteHover2.hover?.markdown).not.toContain('/mnt/secrets')
    expect(remoteHover2.hover?.markdown).not.toContain('/etc/passwd')
    expect(remoteHover2.hover?.markdown).not.toContain('/Users/alice')
    expect(remoteHover2.hover?.markdown).not.toContain(dir)
  }, 20000)

  it('R01-R06: multiplexes queries without lease.tail blocking, frees cancelled hover slots under 40 cancellations, coalesces Cmd-hover->Cmd+Click definitions, and supports workDoneProgress', async () => {
    const { dir, session, service } = await setupWorkspace()
    const extDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-sched-lsp-')))
    cleanups.push(() => rm(extDir, { recursive: true, force: true }))

    const metricsFile = join(extDir, 'metrics.json')
    const serverScript = join(extDir, 'sched-lsp.mjs')
    await writeFile(
      serverScript,
      `
import { writeFileSync } from 'node:fs';
let buf = Buffer.alloc(0);
let defCalls = 0;
let sawWorkDoneProgress = false;
function saveMetrics() {
  writeFileSync(${JSON.stringify(metricsFile)}, JSON.stringify({ defCalls, sawWorkDoneProgress }));
}
function send(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      sawWorkDoneProgress = Boolean(msg.params?.capabilities?.window?.workDoneProgress);
      saveMetrics();
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { hoverProvider: true, definitionProvider: true } } });
    } else if (msg.method === 'initialized') {
      send({ jsonrpc: '2.0', id: 'prog-1', method: 'window/workDoneProgress/create', params: { token: 'load-1' } });
      send({ jsonrpc: '2.0', method: '$/progress', params: { token: 'load-1', value: { kind: 'begin', title: 'Loading' } } });
      setTimeout(() => {
        send({ jsonrpc: '2.0', method: '$/progress', params: { token: 'load-1', value: { kind: 'end' } } });
      }, 120);
    } else if (msg.method === 'textDocument/hover') {
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { contents: 'slow hover' } });
      }, 2500);
    } else if (msg.method === 'textDocument/definition') {
      defCalls += 1;
      saveMetrics();
      setTimeout(() => {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: [{
            uri: msg.params.textDocument.uri,
            range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
          }],
        });
      }, 220);
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
    )
    await chmod(serverScript, 0o755)
    const samplePath = 'src/sched.sched'
    const sampleText = 'alpha\n'
    const sampleHash = sha256(sampleText)
    await writeFile(join(dir, samplePath), sampleText)

    await service.configureCodeIntelligenceServer(
      {
        action: 'upsert_custom_server',
        expectedRevision: 0,
        sessionId: session.id,
        server: {
          id: 'sched-lsp',
          displayName: 'Sched LSP',
          languageIds: ['sched'],
          fileExtensions: ['.sched'],
          executablePath: serverScript,
          nodeExecutablePath: process.execPath,
          args: [],
          enabled: true,
          scope: 'global',
          trustedWorkspace: true,
        },
      },
      localCaller,
    )

    const attached = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)
    // Coalesce 10 rapid sync calls on the same lease (R03)
    const syncResults = await Promise.all(
      Array.from({ length: 10 }, () =>
        service.syncCodeIntelligenceDocuments(
          {
            sessionId: session.id,
            leaseId: attached.leaseId,
            documents: [
              { relativePath: samplePath, expectedContentHash: sampleHash, sourceKind: 'file' },
            ],
          },
          localCaller,
        ),
      ),
    )
    expect(syncResults.some((res) => res.synced.includes(samplePath))).toBe(true)

    // Fire 40 rapid hovers (each preempting/cancelling the previous) — MUST NOT exhaust 24-slot service cap (R02)
    const hoverPromises: Array<Promise<unknown>> = []
    for (let i = 0; i < 40; i += 1) {
      hoverPromises.push(
        service
          .readCodeHover(
            {
              sessionId: session.id,
              leaseId: attached.leaseId,
              operationId: `op-burst-hover-${i}`,
              relativePath: samplePath,
              contentHash: sampleHash,
              sourceKind: 'file',
              position: { line: 0, character: 1 },
            },
            localCaller,
          )
          .catch(() => null),
      )
    }

    // Immediate Cmd-hover definition (#1) cancelled 40ms later, followed 25ms later by Cmd+Click definition (#2)
    // MUST succeed without 'Code intelligence busy' AND coalesce into a SINGLE LSP definition call (R01, R02, R04)!
    const defPreview = service
      .queryCodeLocations(
        {
          sessionId: session.id,
          leaseId: attached.leaseId,
          operationId: 'op-def-preview',
          kind: 'definition',
          relativePath: samplePath,
          contentHash: sampleHash,
          sourceKind: 'file',
          position: { line: 0, character: 2 },
        },
        localCaller,
      )
      .catch(() => null)
    await new Promise((r) => setTimeout(r, 40))
    await service.cancelCodeIntelligenceRequest(
      { sessionId: session.id, leaseId: attached.leaseId, operationId: 'op-def-preview' },
      localCaller,
    )
    await new Promise((r) => setTimeout(r, 25))
    const defClick = await service.queryCodeLocations(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-def-click',
        kind: 'definition',
        relativePath: samplePath,
        contentHash: sampleHash,
        sourceKind: 'file',
        position: { line: 0, character: 2 },
      },
      localCaller,
    )
    expect(defClick.targets).toHaveLength(1)
    await defPreview
    await Promise.all(hoverPromises)

    expect(JSON.parse(await readFile(metricsFile, 'utf8'))).toEqual({
      defCalls: 1,
      sawWorkDoneProgress: true,
    })
  }, 20000)

  it('R08 & R09: skips incompatible earlier Node < 18 in PATH for ts-legacy, and exposes failed startup phase with 3s anti-spin backoff', async () => {
    const { dir, session, service } = await setupWorkspace()
    const extDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-node-fail-')))
    cleanups.push(() => rm(extDir, { recursive: true, force: true }))

    // 1. Multi-candidate Node >= 18 discovery: place fake Node v16.20.0 ahead of real Node in PATH
    const oldNodeBin = join(extDir, 'old-node-bin')
    await mkdir(oldNodeBin, { recursive: true })
    const fakeOldNode = join(oldNodeBin, 'node')
    await writeFile(fakeOldNode, '#!/bin/sh\necho "16.20.0"\n')
    await chmod(fakeOldNode, 0o755)
    await writeFile(
      join(dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: './src', moduleResolution: 'node' } }),
    )

    const prevPath = process.env.PATH
    process.env.PATH = [oldNodeBin, prevPath ?? ''].join(process.platform === 'win32' ? ';' : ':')
    try {
      const reprobed = await service.reprobeCodeIntelligenceServer(
        { sessionId: session.id, serverId: 'typescript', refreshPath: true },
        localCaller,
      )
      const ts = reprobed.statuses.find((s) => s.serverId === 'typescript')
      expect(ts?.engineKind).toBe('ts-legacy')
      expect(ts?.compatibilityIssue).toBeUndefined()
      expect(ts?.nodeExecutablePath).toBeTruthy()
      expect(ts?.nodeExecutablePath).not.toBe(fakeOldNode)
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }

    // 2. Startup failure persistence (phase: 'failed') + 3s anti-spin backoff (R09)
    const spawnCountFile = join(extDir, 'crash-count.txt')
    const crashScript = join(extDir, 'crash-lsp.mjs')
    await writeFile(
      crashScript,
      `
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(spawnCountFile)}, 'x');
process.exit(1);
`,
    )
    await chmod(crashScript, 0o755)
    const failPath = 'src/fail.crash'
    const failText = 'boom\n'
    const failHash = sha256(failText)
    await writeFile(join(dir, failPath), failText)

    await service.configureCodeIntelligenceServer(
      {
        action: 'upsert_custom_server',
        expectedRevision: 0,
        sessionId: session.id,
        server: {
          id: 'crash-lsp',
          displayName: 'Crash LSP',
          languageIds: ['crash'],
          fileExtensions: ['.crash'],
          executablePath: crashScript,
          nodeExecutablePath: process.execPath,
          args: [],
          enabled: true,
          scope: 'global',
          trustedWorkspace: true,
        },
      },
      localCaller,
    )

    const attached = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)
    const syncRes = await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [{ relativePath: failPath, expectedContentHash: failHash, sourceKind: 'file' }],
      },
      localCaller,
    )
    expect(syncRes.unsupported).toEqual([{ relativePath: failPath, reason: 'server_unavailable' }])

    const statusAfterCrash = await service.getCodeIntelligenceStatus(
      { sessionId: session.id, leaseId: attached.leaseId },
      localCaller,
    )
    expect(statusAfterCrash.statuses.find((s) => s.serverId === 'crash-lsp')?.phase).toBe('failed')

    // Immediate hover during 3s backoff MUST NOT spawn a second crashing process!
    const hoverDuringBackoff = await service.readCodeHover(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-crash-backoff',
        relativePath: failPath,
        contentHash: failHash,
        sourceKind: 'file',
        position: { line: 0, character: 1 },
      },
      localCaller,
    )
    expect(hoverDuringBackoff.unsupportedReason).toBe('server_unavailable')
    expect((await readFile(spawnCountFile, 'utf8')).length).toBe(1)

    // Explicit reprobe clears the failure record immediately
    const cleared = await service.reprobeCodeIntelligenceServer(
      { sessionId: session.id, serverId: 'crash-lsp' },
      localCaller,
    )
    expect(cleared.statuses.find((s) => s.serverId === 'crash-lsp')?.phase).toBe('idle')
  }, 20000)

  it('F5 & F8: keeps ts-legacy monotone without thrashing across mixed modern/legacy subprojects and ignores non-executable node on PATH', async () => {
    const { dir, session, service } = await setupWorkspace()
    const extDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-f5-f8-')))
    cleanups.push(() => rm(extDir, { recursive: true, force: true }))

    // Mixed monorepo: root is modern bundler, apps/legacy uses baseUrl, apps/modern uses bundler
    await mkdir(join(dir, 'apps/legacy/src'), { recursive: true })
    await mkdir(join(dir, 'apps/modern/src'), { recursive: true })
    await writeFile(
      join(dir, 'apps/legacy/tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: './src', moduleResolution: 'node' } }),
    )
    await writeFile(
      join(dir, 'apps/modern/tsconfig.json'),
      JSON.stringify({ compilerOptions: { moduleResolution: 'bundler' } }),
    )
    const legacyText = 'export const legacyVal = 1\n'
    const modernText = 'export const modernVal = 2\n'
    await writeFile(join(dir, 'apps/legacy/src/a.ts'), legacyText)
    await writeFile(join(dir, 'apps/modern/src/b.ts'), modernText)

    const attached = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)
    await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [
          {
            relativePath: 'apps/legacy/src/a.ts',
            expectedContentHash: sha256(legacyText),
            sourceKind: 'file',
          },
          {
            relativePath: 'apps/modern/src/b.ts',
            expectedContentHash: sha256(modernText),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    const st1 = await service.getCodeIntelligenceStatus(
      { sessionId: session.id, leaseId: attached.leaseId },
      localCaller,
    )
    const gen1 = st1.statuses.find((s) => s.serverId === 'typescript')?.serverGeneration
    expect(st1.statuses.find((s) => s.serverId === 'typescript')?.engineKind).toBe('ts-legacy')
    expect(gen1).toBeTruthy()

    // Querying modern subproject file MUST NOT downgrade/restart ts-legacy back to tsgo
    await service.readCodeHover(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-f5-modern',
        relativePath: 'apps/modern/src/b.ts',
        contentHash: sha256(modernText),
        sourceKind: 'file',
        position: { line: 0, character: 14 },
      },
      localCaller,
    )
    const st2 = await service.getCodeIntelligenceStatus(
      { sessionId: session.id, leaseId: attached.leaseId },
      localCaller,
    )
    expect(st2.statuses.find((s) => s.serverId === 'typescript')?.serverGeneration).toBe(gen1)

    // F8: Non-executable `node` file as the ONLY entry on PATH falls back cleanly to builtin tsgo + node_missing (never invalid_executable)
    const nonExecBin = join(extDir, 'non-exec-bin')
    await mkdir(nonExecBin, { recursive: true })
    const nonExecNode = join(nonExecBin, 'node')
    await writeFile(nonExecNode, '#!/bin/sh\necho 20.0.0\n')
    await chmod(nonExecNode, 0o644)
    await writeFile(
      join(dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: './src', moduleResolution: 'node' } }),
    )
    const prevPath = process.env.PATH
    process.env.PATH = nonExecBin
    try {
      const reprobed = await service.reprobeCodeIntelligenceServer(
        { sessionId: session.id, serverId: 'typescript' },
        localCaller,
      )
      const ts = reprobed.statuses.find((s) => s.serverId === 'typescript')
      expect(ts?.availability).toBe('builtin')
      expect(ts?.engineKind).toBe('tsgo')
      expect(ts?.compatibilityIssue).toBe('node_missing')
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }
  }, 20000)

  it('XHigh F1 & F5: serves concurrent File B query while File A sync is active and File B sync is pending, and caps hung PATH node scans inside attach budget', async () => {
    const { dir, session, service } = await setupWorkspace()
    const extDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-xhigh-reg-')))
    cleanups.push(() => rm(extDir, { recursive: true, force: true }))

    // 1. Custom LSP with 400ms initialize delay so File A sync is in-flight when user switches to File B
    const slowInitLsp = join(extDir, 'slow-init-lsp.mjs')
    await writeFile(
      slowInitLsp,
      `
let buf = Buffer.alloc(0);
function send(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      setTimeout(() => {
        send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { hoverProvider: true } } });
      }, 350);
    } else if (msg.method === 'textDocument/hover') {
      send({ jsonrpc: '2.0', id: msg.id, result: { contents: 'hover-ok:' + msg.params.textDocument.uri } });
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
    )
    await chmod(slowInitLsp, 0o755)
    const fileA = 'src/file-a.switch'
    const fileB = 'src/file-b.switch'
    const textA = 'alpha\n'
    const textB = 'beta\n'
    await writeFile(join(dir, fileA), textA)
    await writeFile(join(dir, fileB), textB)

    await service.configureCodeIntelligenceServer(
      {
        action: 'upsert_custom_server',
        expectedRevision: 0,
        sessionId: session.id,
        server: {
          id: 'switch-lsp',
          displayName: 'Switch LSP',
          languageIds: ['switchlang'],
          fileExtensions: ['.switch'],
          executablePath: slowInitLsp,
          nodeExecutablePath: process.execPath,
          args: [],
          enabled: true,
          scope: 'global',
          trustedWorkspace: true,
        },
      },
      localCaller,
    )

    const attached = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)
    // Start File A sync (holds syncActive during 350ms initialize), then immediately queue File B sync + query File B
    const syncA = service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [
          { relativePath: fileA, expectedContentHash: sha256(textA), sourceKind: 'file' },
        ],
      },
      localCaller,
    )
    await new Promise((r) => setTimeout(r, 30))
    const syncB = service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [
          { relativePath: fileB, expectedContentHash: sha256(textB), sourceKind: 'file' },
        ],
      },
      localCaller,
    )
    const hoverB = await service.readCodeHover(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        operationId: 'op-hover-b',
        relativePath: fileB,
        contentHash: sha256(textB),
        sourceKind: 'file',
        position: { line: 0, character: 1 },
      },
      localCaller,
    )
    expect(hoverB.hover?.markdown).toContain('file-b.switch')
    expect(hoverB.unsupportedReason).toBeUndefined()
    await Promise.all([syncA, syncB])

    // 2. Multiple hung `node` scripts in PATH MUST NOT exceed attachCodeIntelligence's 10s budget (F5)
    const hungWs = await setupWorkspace()
    const hungDirs: string[] = []
    for (let i = 0; i < 3; i += 1) {
      const binDir = join(extDir, `hung-node-${i}`)
      // oxlint-disable-next-line no-await-in-loop -- Create 3 distinct hung PATH entries.
      await mkdir(binDir, { recursive: true })
      const bin = join(binDir, 'node')
      // oxlint-disable-next-line no-await-in-loop -- Sequential fixture file creation.
      await writeFile(bin, '#!/bin/sh\nsleep 30\n')
      // oxlint-disable-next-line no-await-in-loop -- Executable permission for probe.
      await chmod(bin, 0o755)
      hungDirs.push(binDir)
    }
    await writeFile(
      join(hungWs.dir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { baseUrl: './src', moduleResolution: 'node' } }),
    )
    const prevPath = process.env.PATH
    process.env.PATH = hungDirs.join(process.platform === 'win32' ? ';' : ':')
    try {
      const attachStartedAt = Date.now()
      const hungAttach = await hungWs.service.attachCodeIntelligence(
        { sessionId: hungWs.session.id },
        localCaller,
      )
      // Lightweight attach must not block on hung PATH probes (R07)
      expect(Date.now() - attachStartedAt).toBeLessThan(2000)

      const statusStartedAt = Date.now()
      const hungStatus = await hungWs.service.getCodeIntelligenceStatus(
        { sessionId: hungWs.session.id, leaseId: hungAttach.leaseId },
        localCaller,
      )
      expect(Date.now() - statusStartedAt).toBeLessThan(8500)
      const ts = hungStatus.statuses.find((s) => s.serverId === 'typescript')
      expect(ts?.availability).toBe('builtin')
      expect(ts?.engineKind).toBe('tsgo')
      expect(ts?.compatibilityIssue).toBe('node_incompatible')
    } finally {
      if (prevPath === undefined) delete process.env.PATH
      else process.env.PATH = prevPath
    }
  }, 20000)

  it('enforces holistic ownership: F2 temporary query release, F5 shared discovery cancel isolation, F6 two-slot concurrency, reportedPhase progress lifecycle, and crash failed backoff', async () => {
    const { dir, session, service, events } = await setupWorkspace()
    const extDir = await mkdtemp(join(tmpdir(), 'pact-holistic-lsp-'))
    cleanups.push(() => rm(extDir, { recursive: true, force: true }))

    const logFile = join(extDir, 'lsp-events.jsonl')
    const progressGate = join(extDir, 'end-progress.flag')
    const crashFlag = join(extDir, 'crash.flag')
    const fastServerScript = join(extDir, 'fast-progress-lsp.mjs')
    const slowServerScript = join(extDir, 'slow-start-lsp.mjs')

    await writeFile(
      fastServerScript,
      `
import { appendFileSync, existsSync } from 'node:fs';
let buf = Buffer.alloc(0);
let progressArmed = false;
function log(entry) { appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(entry) + '\\n'); }
function send(msg) {
  const s = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(s) + '\\r\\n\\r\\n' + s);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true } } });
    } else if (msg.method === 'textDocument/didOpen') {
      log({ method: 'didOpen', uri: msg.params.textDocument.uri, text: msg.params.textDocument.text });
      if (!progressArmed) {
        progressArmed = true;
        send({ jsonrpc: '2.0', method: '$/progress', params: { token: 'load-1', value: { kind: 'begin', title: 'Indexing' } } });
        let ended = false;
        const timer = setInterval(() => {
          if (existsSync(${JSON.stringify(crashFlag)})) {
            clearInterval(timer);
            process.exit(1);
          }
          if (!ended && existsSync(${JSON.stringify(progressGate)})) {
            ended = true;
            send({ jsonrpc: '2.0', method: '$/progress', params: { token: 'load-1', value: { kind: 'end' } } });
          }
        }, 40);
      }
    } else if (msg.method === 'textDocument/didClose') {
      log({ method: 'didClose', uri: msg.params.textDocument.uri });
    } else if (msg.method === 'textDocument/hover') {
      send({ jsonrpc: '2.0', id: msg.id, result: { contents: { kind: 'markdown', value: 'ok-hover' } } });
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
    )

    // Second server delays initialize by 1800ms to prove Slot 2 does NOT block fast Server 1 (F6)
    await writeFile(
      slowServerScript,
      `
let buf = Buffer.alloc(0);
function send(msg) {
  const s = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(s) + '\\r\\n\\r\\n' + s);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true } } }), 1800);
    } else if (msg.method === 'textDocument/hover') {
      send({ jsonrpc: '2.0', id: msg.id, result: { contents: { kind: 'markdown', value: 'slow-hover' } } });
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
    )

    await writeFile(join(dir, 'src/a.fast'), 'alpha = 1\n')
    await writeFile(join(dir, 'src/b.fast'), 'beta = 2\n')
    await writeFile(join(dir, 'src/s.slow'), 'gamma = 3\n')

    const c1 = await service.configureCodeIntelligenceServer(
      {
        action: 'upsert_custom_server',
        expectedRevision: 0,
        sessionId: session.id,
        server: {
          id: 'fast-custom',
          displayName: 'Fast Custom',
          languageIds: ['fast'],
          fileExtensions: ['.fast'],
          executablePath: fastServerScript,
          nodeExecutablePath: process.execPath,
          args: [],
          enabled: true,
          scope: 'project',
          projectId: 'proj-ci',
          trustedWorkspace: true,
        },
      },
      localCaller,
    )
    expect(c1?.revision).toBe(1)
    const c2 = await service.configureCodeIntelligenceServer(
      {
        action: 'upsert_custom_server',
        expectedRevision: 1,
        sessionId: session.id,
        server: {
          id: 'slow-custom',
          displayName: 'Slow Custom',
          languageIds: ['slow'],
          fileExtensions: ['.slow'],
          executablePath: slowServerScript,
          nodeExecutablePath: process.execPath,
          args: [],
          enabled: true,
          scope: 'project',
          projectId: 'proj-ci',
          trustedWorkspace: true,
        },
      },
      localCaller,
    )
    expect(c2?.revision).toBe(2)

    const attached = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)

    // 1. F6 Two-slot concurrency: start slow-custom in background (1800ms initialize) while fast-custom starts in parallel!
    const slowSync = service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [
          {
            relativePath: 'src/s.slow',
            expectedContentHash: sha256('gamma = 3\n'),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    await new Promise((r) => setTimeout(r, 80))

    // Attach second lease and start fast-custom immediately -> must finish well BEFORE slow-custom's 1800ms handshake!
    const attached2 = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)
    const fastStart = Date.now()
    const fastSync = await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached2.leaseId,
        documents: [
          {
            relativePath: 'src/b.fast',
            expectedContentHash: sha256('beta = 2\n'),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    expect(fastSync.synced).toEqual(['src/b.fast'])
    expect(Date.now() - fastStart).toBeLessThan(1200)
    await slowSync

    // 2. R05: $/progress begin keeps reportedPhase = 'initializing' while STILL serving queued hover queries!
    await vi.waitFor(async () => {
      const st = await service.getCodeIntelligenceStatus(
        { sessionId: session.id, leaseId: attached2.leaseId },
        localCaller,
      )
      expect(st.statuses.find((s) => s.serverId === 'fast-custom')?.phase).toBe('initializing')
    })

    // 3. F2: Late query for removed/unsynced file `src/a.fast` works via temporary hold and immediately sends didClose!
    const lateHover = await service.readCodeHover(
      {
        sessionId: session.id,
        leaseId: attached2.leaseId,
        operationId: 'op-late-a',
        relativePath: 'src/a.fast',
        contentHash: sha256('alpha = 1\n'),
        sourceKind: 'file',
        position: { line: 0, character: 1 },
      },
      localCaller,
    )
    expect(lateHover.hover?.markdown).toBe('ok-hover')

    await vi.waitFor(async () => {
      const raw = await readFile(logFile, 'utf8')
      const lines = raw
        .trim()
        .split('\n')
        .map((line) => {
          const parsed: unknown = JSON.parse(line)
          return typeof parsed === 'object' && parsed !== null
            ? {
                method: Reflect.get(parsed, 'method'),
                uri: Reflect.get(parsed, 'uri'),
              }
            : { method: undefined, uri: undefined }
        })
      expect(
        lines.some(
          (e) =>
            e.method === 'didClose' && typeof e.uri === 'string' && e.uri.endsWith('/src/a.fast'),
        ),
      ).toBe(true)
    })

    // 4. R05 auto-convergence: $/progress end transitions reportedPhase -> 'ready' without any user query!
    await writeFile(progressGate, 'done')
    await vi.waitFor(async () => {
      const st = await service.getCodeIntelligenceStatus(
        { sessionId: session.id, leaseId: attached2.leaseId },
        localCaller,
      )
      expect(st.statuses.find((s) => s.serverId === 'fast-custom')?.phase).toBe('ready')
    })

    // 5. F1: Cross-lease monotonic disk verification — Lease A holding stale hash H1 cannot overwrite newer disk H2 committed by Lease B!
    const monoFile = 'src/mono.fast'
    const textOld = 'export const v = 1\n'
    const textNew = 'export const v = 2\n'
    await writeFile(join(dir, monoFile), textNew)
    const syncBNew = await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached2.leaseId,
        documents: [
          {
            relativePath: monoFile,
            expectedContentHash: sha256(textNew),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    expect(syncBNew.synced).toEqual([monoFile])
    const syncAStale = await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [
          {
            relativePath: monoFile,
            expectedContentHash: sha256(textOld),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    expect(syncAStale.synced).toEqual([])
    expect(syncAStale.unsupported).toEqual([{ relativePath: monoFile, reason: 'content_stale' }])

    // 6. F5: Concurrent status discovery survives one owner releasing while sibling caller completes cleanly!
    const extraCaller = {
      ownerKey: 'local-temp',
      connectionId: 'main-temp',
      remoteRestricted: false,
    }
    const [resA, resB] = await Promise.allSettled([
      (async () => {
        const p = service.getCodeIntelligenceStatus({ sessionId: session.id }, extraCaller)
        void service.releaseOwnerLeases(extraCaller)
        return p
      })(),
      service.getCodeIntelligenceStatus(
        { sessionId: session.id, leaseId: attached2.leaseId },
        localCaller,
      ),
    ])
    expect(
      resB.status === 'fulfilled' && resB.value.statuses.some((s) => s.serverId === 'fast-custom'),
    ).toBe(true)
    expect(resA.status === 'fulfilled' || resA.status === 'rejected').toBe(true)

    // 7. F6 runtime crash transitions phase -> 'failed' (with 3s backoff), NOT silently 'idle'!
    await writeFile(crashFlag, 'boom')
    await vi.waitFor(
      async () => {
        const st = await service.getCodeIntelligenceStatus(
          { sessionId: session.id, leaseId: attached2.leaseId },
          localCaller,
        )
        expect(st.statuses.find((s) => s.serverId === 'fast-custom')?.phase).toBe('failed')
      },
      { timeout: 6000 },
    )
    expect(
      events.some((ev) =>
        ev.statuses?.some((s) => s.serverId === 'fast-custom' && s.phase === 'failed'),
      ),
    ).toBe(true)
  }, 25000)

  it('never permanently locks lease.syncActive when a pendingSync waiter is superseded or aborted concurrently with sync #1 finishing', async () => {
    const { dir, session, service } = await setupWorkspace()
    const extDir = await mkdtemp(join(tmpdir(), 'pact-sync-race-'))
    cleanups.push(() => rm(extDir, { recursive: true, force: true }))
    const slowStartScript = join(extDir, 'slow-init-lsp.mjs')
    await writeFile(
      slowStartScript,
      `
let buf = Buffer.alloc(0);
function send(msg) {
  const s = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(s) + '\\r\\n\\r\\n' + s);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true } } }), 120);
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
    )
    await writeFile(join(dir, 'src/a.sync'), 'a = 1\n')
    await writeFile(join(dir, 'src/b.sync'), 'b = 2\n')
    await writeFile(join(dir, 'src/c.sync'), 'c = 3\n')

    await service.configureCodeIntelligenceServer(
      {
        action: 'upsert_custom_server',
        expectedRevision: 0,
        sessionId: session.id,
        server: {
          id: 'sync-custom',
          displayName: 'Sync Custom',
          languageIds: ['sync'],
          fileExtensions: ['.sync'],
          executablePath: slowStartScript,
          nodeExecutablePath: process.execPath,
          args: [],
          enabled: true,
          scope: 'project',
          projectId: 'proj-ci',
          trustedWorkspace: true,
        },
      },
      localCaller,
    )

    const attached = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)
    // Start Sync #1 (holds lease.syncActive while server initializes), queue Sync #2, then supersede/release race
    const sync1 = service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [
          {
            relativePath: 'src/a.sync',
            expectedContentHash: sha256('a = 1\n'),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    const sync2 = service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [
          {
            relativePath: 'src/b.sync',
            expectedContentHash: sha256('b = 2\n'),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    // Sync #3 supersedes Sync #2 while Sync #1 is still in flight; all must settle cleanly without locking syncActive.
    const sync3 = service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [
          {
            relativePath: 'src/c.sync',
            expectedContentHash: sha256('c = 3\n'),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    const [r1, r2, r3] = await Promise.all([sync1, sync2, sync3])
    expect(r1.synced).toEqual([])
    expect(r2.synced).toEqual([])
    expect(r3.synced).toEqual(['src/c.sync'])

    // Subsequent Sync #4 on the same lease completes immediately (<2s), proving syncActive is cleared.
    const startedAt = Date.now()
    const r4 = await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: attached.leaseId,
        documents: [
          {
            relativePath: 'src/a.sync',
            expectedContentHash: sha256('a = 1\n'),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    expect(r4.synced).toEqual(['src/a.sync'])
    expect(Date.now() - startedAt).toBeLessThan(2000)
  }, 15000)

  it('R02/R03/R04: supports 3 concurrent ServerPool slots before LRU eviction and prioritizes most-recently-synced lease on replay', async () => {
    const { dir, service, session } = await setupWorkspace()
    const toolDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-ci-3slot-')))
    cleanups.push(() => rm(toolDir, { recursive: true, force: true }))

    const makePidServer = async (name: string) => {
      const pidFile = join(toolDir, `${name}.pid`)
      const openLogFile = join(toolDir, `${name}.opens.log`)
      const script = join(toolDir, `${name}.mjs`)
      await writeFile(
        script,
        `
import { appendFileSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
let buf = Buffer.alloc(0);
function send(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true } } });
    } else if (msg.method === 'textDocument/didOpen') {
      appendFileSync(${JSON.stringify(openLogFile)}, String(process.pid) + ':' + String(msg.params?.textDocument?.uri ?? '') + '\\n', 'utf8');
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
      )
      return { pidFile, openLogFile, script }
    }

    const s1 = await makePidServer('slot1')
    const s2 = await makePidServer('slot2')
    const s3 = await makePidServer('slot3')
    const s4 = await makePidServer('slot4')

    const servers = [
      { id: 'slot-1', ext: '.s1', script: s1.script },
      { id: 'slot-2', ext: '.s2', script: s2.script },
      { id: 'slot-3', ext: '.s3', script: s3.script },
      { id: 'slot-4', ext: '.s4', script: s4.script },
    ]
    let rev = 0
    for (const item of servers) {
      // oxlint-disable-next-line no-await-in-loop -- Sequential settings revision chain.
      await writeFile(join(dir, `src/f${item.ext}`), `val = "${item.id}"\n`)
      // oxlint-disable-next-line no-await-in-loop -- Sequential settings revision chain.
      const res = await service.configureCodeIntelligenceServer(
        {
          action: 'upsert_custom_server',
          expectedRevision: rev,
          sessionId: session.id,
          server: {
            id: item.id,
            displayName: item.id,
            languageIds: [item.id],
            fileExtensions: [item.ext],
            executablePath: item.script,
            nodeExecutablePath: process.execPath,
            args: [],
            enabled: true,
            scope: 'project',
            projectId: 'proj-ci',
            trustedWorkspace: true,
          },
        },
        localCaller,
      )
      rev = res!.revision
    }
    await writeFile(join(dir, 'src/newer.s2'), 'val = "newer"\n')

    const lease1 = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)
    const lease2 = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)

    // Sync 3 distinct servers -> ALL 3 must remain alive simultaneously (3-slot ServerPool)!
    await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: lease1.leaseId,
        documents: [
          {
            relativePath: 'src/f.s1',
            expectedContentHash: sha256('val = "slot-1"\n'),
            sourceKind: 'file',
          },
          {
            relativePath: 'src/f.s2',
            expectedContentHash: sha256('val = "slot-2"\n'),
            sourceKind: 'file',
          },
          {
            relativePath: 'src/f.s3',
            expectedContentHash: sha256('val = "slot-3"\n'),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    const pid1 = Number((await readFile(s1.pidFile, 'utf8')).trim())
    const pid2 = Number((await readFile(s2.pidFile, 'utf8')).trim())
    const pid3 = Number((await readFile(s3.pidFile, 'utf8')).trim())
    expect(isPidAlive(pid1)).toBe(true)
    expect(isPidAlive(pid2)).toBe(true)
    expect(isPidAlive(pid3)).toBe(true)

    // Sync lease2 later on slot-2 (`lastSyncedAt` newer than lease1) so replay prioritizes lease2!
    await new Promise((r) => setTimeout(r, 20))
    await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: lease2.leaseId,
        documents: [
          {
            relativePath: 'src/newer.s2',
            expectedContentHash: sha256('val = "newer"\n'),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )

    // Restart slot-2 via reprobe -> replay on the NEW PID must open lease2's `src/newer.s2` BEFORE lease1's `src/f.s2`!
    await service.reprobeCodeIntelligenceServer(
      { sessionId: session.id, serverId: 'slot-2', restart: true },
      localCaller,
    )
    const restartedPid2 = Number((await readFile(s2.pidFile, 'utf8')).trim())
    expect(restartedPid2).not.toBe(pid2)
    let replayedLines: string[] = []
    await vi.waitFor(async () => {
      replayedLines = (await readFile(s2.openLogFile, 'utf8'))
        .trim()
        .split('\n')
        .filter((line) => line.startsWith(`${restartedPid2}:`))
      expect(replayedLines.length).toBeGreaterThanOrEqual(2)
    })
    expect(replayedLines[0]).toContain('src/newer.s2')
    expect(replayedLines[1]).toContain('src/f.s2')

    // Starting a 4th server evicts oldest LRU server (`slot-1`), keeping 3 active slots (`slot-2`, `slot-3`, `slot-4`)
    await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: lease2.leaseId,
        documents: [
          {
            relativePath: 'src/newer.s2',
            expectedContentHash: sha256('val = "newer"\n'),
            sourceKind: 'file',
          },
          {
            relativePath: 'src/f.s4',
            expectedContentHash: sha256('val = "slot-4"\n'),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )
    const pid4 = Number((await readFile(s4.pidFile, 'utf8')).trim())
    expect(isPidAlive(pid4)).toBe(true)
    await vi.waitFor(() => expect(isPidAlive(pid1)).toBe(false), { timeout: 5000 })
    expect(isPidAlive(pid3)).toBe(true)
  }, 20000)

  it('R02/R10: retains zero-doc warm server for 10m via hasOpenedDocument (even without hover) and never extends lastUsed on didClose', async () => {
    const { dir, service, session } = await setupWorkspace()
    const toolDir = await realpath(await mkdtemp(join(tmpdir(), 'pact-ci-ttl-')))
    cleanups.push(() => rm(toolDir, { recursive: true, force: true }))

    const pidFile = join(toolDir, 'ttl.pid')
    const script = join(toolDir, 'ttl-lsp.mjs')
    await writeFile(
      script,
      `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
let buf = Buffer.alloc(0);
function send(msg) {
  const json = JSON.stringify(msg);
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
}
process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  for (;;) {
    const idx = buf.indexOf('\\r\\n\\r\\n');
    if (idx < 0) break;
    const m = /Content-Length:\\s*(\\d+)/i.exec(buf.subarray(0, idx).toString('utf8'));
    if (!m) break;
    const len = Number(m[1]);
    if (buf.length < idx + 4 + len) break;
    const msg = JSON.parse(buf.subarray(idx + 4, idx + 4 + len).toString('utf8'));
    buf = buf.subarray(idx + 4 + len);
    if (msg.method === 'initialize') {
      send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true } } });
    } else if (msg.method === 'shutdown') {
      send({ jsonrpc: '2.0', id: msg.id, result: null });
    } else if (msg.method === 'exit') {
      process.exit(0);
    }
  }
});
`,
    )
    await writeFile(join(dir, 'src/doc.ttl'), 'hello = 1\n')
    await service.configureCodeIntelligenceServer(
      {
        action: 'upsert_custom_server',
        expectedRevision: 0,
        sessionId: session.id,
        server: {
          id: 'ttl-custom',
          displayName: 'TTL Custom',
          languageIds: ['ttl'],
          fileExtensions: ['.ttl'],
          executablePath: script,
          nodeExecutablePath: process.execPath,
          args: [],
          enabled: true,
          scope: 'project',
          projectId: 'proj-ci',
          trustedWorkspace: true,
        },
      },
      localCaller,
    )

    const lease = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)
    await service.syncCodeIntelligenceDocuments(
      {
        sessionId: session.id,
        leaseId: lease.leaseId,
        documents: [
          {
            relativePath: 'src/doc.ttl',
            expectedContentHash: sha256('hello = 1\n'),
            sourceKind: 'file',
          },
        ],
      },
      localCaller,
    )

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Inspect internal ServerPool state in white-box TTL test.
    const internalPool = Reflect.get(service, 'pool') as {
      servers: Array<{
        hasOpenedDocument: boolean
        hasRespondedToQuery: boolean
        lastUsed: number
        documents: Map<string, unknown>
      }>
    }
    const instance = internalPool.servers[0]!
    expect(instance.hasOpenedDocument).toBe(true)
    expect(instance.hasRespondedToQuery).toBe(false)

    // Backdate lastUsed by 90s BEFORE releasing the lease (`didClose`).
    // didClose must NOT refresh lastUsed, AND the 10m warm TTL (600s) must keep the process alive past 60s!
    const backdated90s = Date.now() - 90_000
    instance.lastUsed = backdated90s
    await service.releaseCodeIntelligence({ leaseId: lease.leaseId }, localCaller)
    expect(instance.documents.size).toBe(0)
    expect(instance.lastUsed).toBe(backdated90s)

    // Wait >1.2s so ServerPool's 1s idle sweep runs at least once -> server MUST remain alive at 90s idle!
    await new Promise((r) => setTimeout(r, 1_250))
    expect(internalPool.servers).toContain(instance)

    // Backdate past 600s (10m) -> ServerPool's 1s idle sweep MUST now evict the zero-doc server!
    instance.lastUsed = Date.now() - 605_000
    await vi.waitFor(() => expect(internalPool.servers).toHaveLength(0), { timeout: 4000 })
  }, 15000)
})
