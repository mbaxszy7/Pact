import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import type { SessionWorktreeManager } from '../session-worktree/session-worktree-manager'

import { CodeIntelligenceService } from './code-intelligence-service'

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

  const events: unknown[] = []
  const service = new CodeIntelligenceService(db, manager, runtime, (ev) => events.push(ev))
  cleanups.push(() => service.dispose(Date.now() + 4000))

  return { dir, db, project, session, service, events, helperContent, mainContent, dtsContent }
}

const localCaller = { ownerKey: 'local', connectionId: 'main-1', remoteRestricted: false }
const remoteCaller = { ownerKey: 'remote', connectionId: 'rem-1', remoteRestricted: true }

describe('CodeIntelligenceService', () => {
  it('runs real bundled tsc@7.0.2 for hover, definition, references, symbols, external .d.ts grants, and Diff snapshot gating', async () => {
    const { dir, session, service, mainContent, helperContent, dtsContent } = await setupWorkspace()
    const mainHash = sha256(mainContent)
    const helperHash = sha256(helperContent)

    const attached = await service.attachCodeIntelligence({ sessionId: session.id }, localCaller)
    expect(attached.projectId).toBe('proj-ci')
    const tsStatus = attached.statuses.find((s) => s.serverId === 'typescript')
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
    const remoteCustom = remoteAttach.statuses.find((s) => s.serverId === 'mini-custom')
    expect(remoteCustom?.availability).toBe('available')
    expect(remoteCustom?.executablePath).toBeUndefined()
    expect(remoteCustom?.nodeExecutablePath).toBeUndefined()
    expect(remoteCustom?.displayName).toBe('mini-custom')

    const remoteStatus = await service.getCodeIntelligenceStatus(
      { sessionId: session.id, leaseId: remoteAttach.leaseId },
      remoteCaller,
    )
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
})
