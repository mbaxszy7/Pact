import { expect, test } from '@playwright/test'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import type { SecretStorageAdapter } from '../../../apps/desktop/src/main/modules/remote-host/remote-control-store.js'
import type { UtilityProcessClient } from '../../../apps/desktop/src/main/utility-process/client.js'
import type {
  ConversationPatch,
  DesktopBridge,
  ProjectImageReadInput,
  RpcResult,
  RuntimePreparation,
} from '../../../packages/contracts/src/index.js'

import { RemoteHostService } from '../../../apps/desktop/src/main/modules/remote-host/remote-host-service.js'
import {
  createPactWebServer,
  hashWebPassword,
  resolveWebServerConfig,
} from '../../../apps/web/src/server/index.js'
import { defaultBuiltInAdvisorRole } from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import { createRemoteRelayServer } from '../../../packages/remote-relay/src/relay-server.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')
const webClientDistDir = resolve(import.meta.dirname, '../../../apps/web/dist/client')

function callPeer<T>(fn: () => T): RpcResult<T> {
  try {
    return { ok: true as const, value: fn() }
  } catch (error) {
    return {
      ok: false as const,
      error: {
        code: 'VALIDATION' as const,
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
}

/** Builds a valid > 280 KiB binary PNG header + padded IDAT payload so Host streams it via remoteStreamId + project-image.chunk.request. */
function buildLargeFakePngBytes(minBytes = 300 * 1024): Buffer {
  // Minimal valid 1x1 PNG header + large tEXt padding chunk + IEND so raster-header inspection succeeds
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const ihdr = Buffer.from([
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02,
    0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a, 0x73,
  ])
  const padPayload = randomBytes(minBytes)
  const chunkLen = Buffer.alloc(4)
  chunkLen.writeUInt32BE(padPayload.length, 0)
  const chunkType = Buffer.from('tEXt', 'ascii')
  const crcPlaceholder = Buffer.alloc(4)
  const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82])
  return Buffer.concat([sig, ihdr, chunkLen, chunkType, padPayload, crcPlaceholder, iend])
}

test('Pact Web Real E2E: auth gate, SW bypass, first-frame relay auth, SPAKE2/SAS pairing, E2EE workspace + sandbox + blob image + terminal, multi-tab takeover, and sign-out', async ({
  browser,
}) => {
  test.setTimeout(120_000)

  const webPassword = 'fixture-web-e2e-password'
  const passwordHash = await hashWebPassword(webPassword)
  const peerDataDir = await mkdtemp(join(tmpdir(), 'pact-web-real-e2e-'))
  const webSessionFile = join(peerDataDir, 'web-sessions.json')
  let webServer = await createPactWebServer(
    resolveWebServerConfig(
      {},
      {
        host: '127.0.0.1',
        port: 0,
        authMode: 'password',
        passwordHash,
        sessionFile: webSessionFile,
        staticDir: webClientDistDir,
      },
    ),
  )

  const relayToken = 'pact-web-e2e-relay-token'
  const relay = await createRemoteRelayServer({
    host: '127.0.0.1',
    port: 0,
    relayToken,
    allowedWebOrigins: new Set([webServer.url]),
  })

  const peerDbPath = join(peerDataDir, 'peer.sqlite')
  const peerRepoDir = join(peerDataDir, 'remote-web-e2e')
  await mkdir(peerRepoDir, { recursive: true })
  const largeImagePath = join(peerRepoDir, 'diagram-large.png')
  const largeImageBytes = buildLargeFakePngBytes(300 * 1024)
  await writeFile(largeImagePath, largeImageBytes)
  const canonicalLargeImagePath = await realpath(largeImagePath)
  const imageStat = await stat(canonicalLargeImagePath, { bigint: true })

  const peerDb = await PactDatabase.open({ filePath: peerDbPath, migrationsFolder })
  const remoteProjectId = randomUUID()
  const remoteSessionId = randomUUID()
  const remoteTerminalId = randomUUID()
  const remoteBaselineId = randomUUID()
  const remoteTrailId = randomUUID()
  const remoteStep1Id = randomUUID()
  const remoteStep2Id = randomUUID()
  const remoteStep3Id = randomUUID()
  const longTrailFilePath =
    'src/app/activity-feed/components/activity-timeline-details/main-activity-timeline.component.ts'
  const longTrailFileContent =
    Array.from({ length: 45 }, (_, idx) => `// line ${idx + 1}`).join('\n') + '\n'
  const longTrailFileHash = createHash('sha256').update(longTrailFileContent).digest('hex')
  const remoteProposalId = randomUUID()
  const remoteProposalContent =
    '---\nname: remote-e2e-proposal\ndescription: Authored in remote E2EE session.\n---\n# Remote Skill Proposal\nConfirmed over E2EE.\n'
  const remoteProposalHash = createHash('sha256').update(remoteProposalContent).digest('hex')
  const remoteNow = new Date().toISOString()
  const appBeforeContent = 'export function greet(): string {\n  return "hi"\n}\n'
  const appAfterContent =
    'export function greet(name: string): string {\n  return `hi ${name}`\n}\n'
  const appBeforeHash = createHash('sha256').update(appBeforeContent).digest('hex')
  const appAfterHash = createHash('sha256').update(appAfterContent).digest('hex')
  const helperContent = 'export const VERSION = "1.0.0"\n'
  const helperHash = createHash('sha256').update(helperContent).digest('hex')
  const remoteDecisions: Array<{
    sessionId: string
    scopeKey: string
    filePath: string
    hunkKey: string
    decision: 'accepted' | 'rejected' | 'pending'
    baseHash: string | null
    modifiedHash: string | null
    updatedAt: string
  }> = []

  peerDb.projectCatalogRepository.add({
    id: remoteProjectId,
    name: 'remote-web-e2e',
    directoryPath: peerRepoDir,
    kind: 'git',
    createdAt: remoteNow,
  })
  peerDb.sessionRepository.create(
    {
      id: remoteSessionId,
      projectId: remoteProjectId,
      title: 'Web E2EE Audit Session',
      createdAt: remoteNow,
    },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
    null,
    undefined,
    undefined,
    { titleSource: 'user' },
  )
  const peerRun = peerDb.conversationRepository.beginRun({
    sessionId: remoteSessionId,
    clientMessageId: randomUUID(),
    content: 'Inspect remote Pact Web E2EE workspace.',
    expectedCommentsRevision: 0,
    commentIds: [],
    agentId: 'codex',
    settingsRevision: 1,
    model: null,
    effort: null,
  })
  peerDb.conversationRepository.applyEvent(remoteSessionId, peerRun.run.id, {
    type: 'turn.started',
    agentId: 'codex',
    turnId: 'web-e2e-turn-1',
  })
  peerDb.conversationRepository.applyEvent(remoteSessionId, peerRun.run.id, {
    type: 'text.completed',
    agentId: 'codex',
    turnId: 'web-e2e-turn-1',
    outputId: 'web-e2e-out-1',
    text: 'E2EE_WEB_HYDRATED_REPLY_OK\n\n```html preview\n<div id="sandbox-probe">SANDBOX_HTML_RENDERED_OK</div><div id="sandbox-origin"></div><script>document.getElementById("sandbox-origin").textContent = String(window.origin); fetch("/api/auth/session").then(() => { document.getElementById("sandbox-probe").textContent = "LEAKED"; }).catch(() => {});</script>\n```',
  })
  peerDb.conversationRepository.applyEvent(remoteSessionId, peerRun.run.id, {
    type: 'turn.completed',
    agentId: 'codex',
    turnId: 'web-e2e-turn-1',
    outcome: 'completed',
  })
  peerDb.conversationRepository.recordNativeEffects(peerRun.run.id, 'settled')
  const recordedTrail = peerDb.conversationRepository.recordRunCodeTrail({
    sessionId: remoteSessionId,
    runId: peerRun.run.id,
    trail: {
      trailId: remoteTrailId,
      segmentOrdinal: 0,
      title: 'Web E2EE Greeting Walkthrough',
      mode: 'changes',
      scope: 'session',
      createdAt: remoteNow,
      steps: [
        {
          stepId: remoteStep1Id,
          title: 'Updated greeting signature',
          body: 'Inspect the parameterized greeting helper over E2EE.',
          filePath: 'src/app.ts',
          startLine: 1,
          endLine: 3,
          viewMode: 'diff',
          contentHash: appAfterHash,
        },
        {
          stepId: remoteStep2Id,
          title: 'Inspect helper constant',
          body: 'Verify the exported version constant.',
          filePath: 'src/helper.ts',
          startLine: 1,
          endLine: 1,
          viewMode: 'file',
          contentHash: helperHash,
        },
        {
          stepId: remoteStep3Id,
          title: 'Wire standalone timeline dependencies',
          body: 'Confirm standalone **directive imports** stay intact.',
          filePath: longTrailFilePath,
          startLine: 12345,
          endLine: 12345,
          viewMode: 'file',
          contentHash: longTrailFileHash,
        },
      ],
    },
  })
  expect(recordedTrail.ok).toBe(true)

  const seededProposal = peerDb.pactSkillsRepository.createOrGetIdempotent({
    id: remoteProposalId,
    sessionId: remoteSessionId,
    runId: peerRun.run.id,
    nativeCallId: 'call-web-e2e-skill-1',
    requestHash: remoteProposalHash,
    scope: 'global',
    name: 'remote-e2e-proposal',
    operation: 'create',
    proposedHash: remoteProposalHash,
    proposedContent: remoteProposalContent,
  })
  expect(seededProposal.status).toBe('pending')

  const remotePreparation: RuntimePreparation = {
    firstUse: false,
    agents: [
      {
        agentId: 'codex',
        enabled: true,
        state: 'ready',
        version: 'codex-cli 0.180.0',
        executablePath: '/usr/local/bin/codex',
        checkedAt: remoteNow,
      },
      {
        agentId: 'claude',
        enabled: true,
        state: 'ready',
        version: '2.1.358 (Claude Code)',
        executablePath: '/usr/local/bin/claude',
        checkedAt: remoteNow,
      },
      { agentId: 'agy', enabled: false, state: 'missing', checkedAt: remoteNow },
    ],
  }

  let remoteTerminalOutput = 'REMOTE_TERMINAL_E2EE_OUTPUT_OK\r\n'
  let remoteTerminalSeq = 2
  let peerPatchListener: ((patch: ConversationPatch, progress: boolean) => void) | undefined
  const sentFollowUpRuns: Array<{ runId: string; userMessageId: string }> = []

  const buildRemoteTerminalSummary = (ownerKey?: string) => ({
    id: remoteTerminalId,
    projectId: remoteProjectId,
    index: 1,
    title: 'zsh',
    shell: 'zsh',
    cwd: peerRepoDir,
    state: 'running' as const,
    hasActiveChild: false,
    childCount: 0,
    exitCode: null,
    cols: 100,
    rows: 24,
    seq: remoteTerminalSeq,
    inputEpoch: 1,
    inputModes: { bracketedPaste: false, applicationCursor: false },
    ...(ownerKey ? { controlRole: 'controller' as const } : {}),
  })

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Real PactDatabase-backed peer utility client for RemoteHostService.
  const fakeRemoteUtility = new Proxy(
    {
      subscribeConversation: (listener: (patch: ConversationPatch, progress: boolean) => void) => {
        peerPatchListener = listener
        return () => {
          peerPatchListener = undefined
        }
      },
      subscribeSessionCatalogPush: () => () => undefined,
      subscribeRuntimePreparationInvalidated: () => () => undefined,
      setConversationInterests: async () => ({
        ok: true as const,
        value: { ready: true as const },
      }),
      releaseConversationInputs: async () => ({
        ok: true as const,
        value: { ready: true as const },
      }),
      releaseProviderUsageOwner: async () => ({
        ok: true as const,
        value: { ready: true as const },
      }),
      getRuntimePreparation: async () => ({ ok: true as const, value: remotePreparation }),
      getProjectCatalog: async () => callPeer(() => peerDb.projectCatalogRepository.read()),
      getSessionCatalog: async (input: { projectId: string; cursor?: never }) =>
        callPeer(() => {
          const page = peerDb.sessionRepository.readPage(input.projectId, input.cursor)
          return {
            ...page,
            sessions: page.sessions.map((session) =>
              Object.assign({}, session, { workspaceGeneration: 0 }),
            ),
          }
        }),
      getSessionPage: async (
        input: Parameters<typeof peerDb.sessionRepository.readSessionPage>[0],
      ) =>
        callPeer(() => {
          const page = peerDb.sessionRepository.readSessionPage(input)
          return {
            ...page,
            sessions: page.sessions.map((session) =>
              Object.assign({}, session, { workspaceGeneration: 0 }),
            ),
          }
        }),
      getSessionGroups: async (
        input: Parameters<typeof peerDb.sessionRepository.readSessionGroups>[0],
      ) => callPeer(() => peerDb.sessionRepository.readSessionGroups(input)),
      getSessionSettings: async (input: { sessionId: string }) =>
        callPeer(() => {
          const found = peerDb.sessionRepository.find(input.sessionId)
          if (!found) throw new Error('Session not found')
          return {
            leadSwitchBlockReason: null,
            session: { ...found, workspaceGeneration: 0 },
            modelCatalogs: {
              claude: {
                agentId: 'claude' as const,
                status: 'available' as const,
                models: [],
                checkedAt: remoteNow,
              },
              codex: {
                agentId: 'codex' as const,
                status: 'available' as const,
                models: [],
                checkedAt: remoteNow,
              },
            },
          }
        }),
      saveSessionSettings: async (input: {
        sessionId: string
        settings: Parameters<typeof peerDb.sessionRepository.saveSettings>[1]
        expectedRevision?: number
        stopReadOnlyRoleIds?: readonly string[]
      }) =>
        callPeer(() => {
          const catalogChange = peerDb.sessionRepository.saveSettings(
            input.sessionId,
            input.settings,
            input.expectedRevision,
            input.stopReadOnlyRoleIds,
          )
          return {
            catalogChange: {
              ...catalogChange,
              session: { ...catalogChange.session, workspaceGeneration: 0 },
            },
            modelCatalogs: {
              claude: {
                agentId: 'claude' as const,
                status: 'available' as const,
                models: [],
                checkedAt: remoteNow,
              },
              codex: {
                agentId: 'codex' as const,
                status: 'available' as const,
                models: [],
                checkedAt: remoteNow,
              },
            },
          }
        }),
      getConversation: async (
        input: Parameters<typeof peerDb.conversationRepository.readPage>[0],
      ) =>
        callPeer(() => {
          const page = peerDb.conversationRepository.readPage(input)
          return page.scope === 'messages'
            ? {
                ...page,
                header: {
                  ...page.header,
                  session: { ...page.header.session, workspaceGeneration: 0 },
                  sessionIssues: {
                    sessionId: page.header.session.id,
                    inputGate: 'open' as const,
                    leadDelivery: 'immediate' as const,
                    agents: [],
                  },
                },
              }
            : page
        }),
      readProjectFile: async (input: { sessionId: string; path: string }) => {
        const content =
          input.path === 'src/app.ts'
            ? appAfterContent
            : input.path === 'src/helper.ts'
              ? helperContent
              : input.path === longTrailFilePath
                ? longTrailFileContent
                : '# Remote Pact File Preview\n'
        const contentHash =
          input.path === 'src/app.ts'
            ? appAfterHash
            : input.path === 'src/helper.ts'
              ? helperHash
              : input.path === longTrailFilePath
                ? longTrailFileHash
                : createHash('sha256').update(content).digest('hex')
        return {
          ok: true as const,
          value: {
            sessionId: input.sessionId,
            relativePath: input.path,
            anchorPath: input.path,
            content,
            contentHash,
            lineCount: content.split('\n').length,
            updatedAt: remoteNow,
          },
        }
      },
      saveCommentDraft: async (
        input: Parameters<typeof peerDb.conversationRepository.saveCommentDraft>[0],
      ) =>
        callPeer(() => {
          let effectiveInput = input
          if (input.mode === 'create' && input.anchor.type === 'file' && input.anchor.trail) {
            const resolvedTrail = peerDb.conversationRepository.resolveSessionCodeTrailAnchor({
              sessionId: input.sessionId,
              filePath: input.anchor.path,
              trailId: input.anchor.trail.trailId,
              stepId: input.anchor.trail.stepId,
            })
            if (resolvedTrail) {
              effectiveInput = { ...input, anchor: { ...input.anchor, trail: resolvedTrail } }
            }
          }
          const patch = peerDb.conversationRepository.saveCommentDraft(effectiveInput)
          peerPatchListener?.(patch, false)
          return patch
        }),
      sendConversationMessage: async (input: {
        sessionId: string
        clientMessageId: string
        content: string
        commentIds?: string[]
        expectedCommentsRevision?: number
        freezeDrafts?: boolean
      }) =>
        callPeer(() => {
          const session = peerDb.sessionRepository.find(input.sessionId)
          const started = peerDb.conversationRepository.beginRun({
            sessionId: input.sessionId,
            clientMessageId: input.clientMessageId,
            content: input.content,
            commentIds: input.commentIds ?? [],
            expectedCommentsRevision: input.expectedCommentsRevision ?? 0,
            ...(input.freezeDrafts ? { freezeDrafts: true } : {}),
            agentId: 'codex',
            settingsRevision: session?.settingsRevision ?? 1,
            model: null,
            effort: null,
          })
          sentFollowUpRuns.push({
            runId: started.run.id,
            userMessageId: input.clientMessageId,
          })
          peerPatchListener?.(started.patch, false)
          return started.patch
        }),
      readProjectImage: async (input: ProjectImageReadInput) => ({
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          relativePath: input.path,
          mimeType: 'image/png' as const,
          width: 2,
          height: 2,
          byteLength: largeImageBytes.length,
          revision: 'img-rev-1',
          streamGrantMeta: {
            canonicalPath: canonicalLargeImagePath,
            device: imageStat.dev.toString(),
            inode: imageStat.ino.toString(),
            byteLength: largeImageBytes.length,
            mtimeNs: imageStat.mtimeNs.toString(),
            ctimeNs: imageStat.ctimeNs.toString(),
            mimeType: 'image/png' as const,
          },
        },
      }),
      listTerminals: async (input: { projectId: string }, ownerKey?: string) => ({
        ok: true as const,
        value: {
          projectId: input.projectId,
          terminals:
            input.projectId === remoteProjectId ? [buildRemoteTerminalSummary(ownerKey)] : [],
          activeTerminalId: input.projectId === remoteProjectId ? remoteTerminalId : null,
        },
      }),
      readRemoteTerminalView: async (_input: unknown, ownerKey?: string) => ({
        ok: true as const,
        value: {
          kind: 'snapshot' as const,
          terminal: buildRemoteTerminalSummary(ownerKey),
          snapshotVersion: remoteTerminalSeq,
          seq: remoteTerminalSeq,
          cols: 100,
          rows: 24,
          offset: 0,
          totalBytes: Buffer.byteLength(remoteTerminalOutput, 'utf8'),
          text: remoteTerminalOutput,
          nextOffset: null,
          inputModes: { bracketedPaste: false, applicationCursor: false },
        },
      }),
      claimTerminalControl: async (_input: unknown, ownerKey?: string) => ({
        ok: true as const,
        value: { claimed: true, terminal: buildRemoteTerminalSummary(ownerKey) },
      }),
      writeTerminal: async (input: { data: string }) => {
        remoteTerminalSeq += 1
        remoteTerminalOutput += input.data
        return { ok: true as const, value: { written: true as const, acceptedSeq: 0 } }
      },
      resizeTerminal: async () => ({ ok: true as const, value: { resized: true } }),
      releaseRemoteTerminalControl: async () => ({ ok: true as const, value: { released: 1 } }),
      listProjectScripts: async () => ({ ok: true as const, value: { scripts: [] } }),
      readWorkspaceChanges: async () => ({
        ok: true as const,
        value: { sessionId: remoteSessionId, files: [], totalCount: 0, hasMore: false },
      }),
      readWorkingTreeDiff: async () => ({
        ok: true as const,
        value: {
          sessionId: remoteSessionId,
          gitSupported: true,
          branchName: 'main',
          headCommitOid: '1'.repeat(40),
          fileCount: 1,
          additions: 2,
          deletions: 2,
          files: [
            {
              path: 'src/app.ts',
              previousPath: null,
              kind: 'modified' as const,
              additions: 2,
              deletions: 2,
              before: { hash: appBeforeHash, bytes: appBeforeContent.length, mode: 0o100644 },
              after: { hash: appAfterHash, bytes: appAfterContent.length, mode: 0o100644 },
              hidden: false,
              reason: null,
            },
          ],
          nextPath: null,
          unavailableReason: null,
        },
      }),
      readSessionDiff: async () => ({
        ok: true as const,
        value: {
          sessionId: remoteSessionId,
          baselineCheckpointId: remoteBaselineId,
          headCheckpointId: null,
          fromCheckpointId: null,
          toCheckpointId: null,
          target: 'working_tree' as const,
          fileCount: 1,
          additions: 2,
          deletions: 2,
          files: [
            {
              path: 'src/app.ts',
              previousPath: null,
              kind: 'modified' as const,
              additions: 2,
              deletions: 2,
              before: { hash: appBeforeHash, bytes: appBeforeContent.length, mode: 0o100644 },
              after: { hash: appAfterHash, bytes: appAfterContent.length, mode: 0o100644 },
              hidden: false,
              reason: null,
            },
          ],
          nextPath: null,
          unavailableReason: null,
        },
      }),
      readSessionDiffFile: async (input: {
        sessionId: string
        path: string
        side: 'before' | 'after'
      }) => ({
        ok: true as const,
        value: {
          status: 'available' as const,
          changeSetId: remoteBaselineId,
          side: input.side,
          file: {
            sessionId: input.sessionId,
            relativePath: input.path,
            anchorPath: input.path,
            content: input.side === 'before' ? appBeforeContent : appAfterContent,
            contentHash: input.side === 'before' ? appBeforeHash : appAfterHash,
            lineCount: 3,
            updatedAt: remoteNow,
          },
          patchCount: 1,
        },
      }),
      listProjectDirectory: async (input: { sessionId: string; relativePath: string }) => ({
        ok: true as const,
        value: {
          sessionId: input.sessionId,
          scopeRootLabel: 'remote-web-e2e',
          relativePath: input.relativePath,
          entries:
            input.relativePath === ''
              ? [{ name: 'src', relativePath: 'src', kind: 'directory' as const, ignored: false }]
              : [
                  {
                    name: 'app.ts',
                    relativePath: 'src/app.ts',
                    kind: 'file' as const,
                    ignored: false,
                    size: appAfterContent.length,
                  },
                  {
                    name: 'helper.ts',
                    relativePath: 'src/helper.ts',
                    kind: 'file' as const,
                    ignored: false,
                    size: helperContent.length,
                  },
                ],
          nextCursor: null,
          truncated: false,
        },
      }),
      readCodeTrail: async (input: { sessionId: string; trailId: string; runId?: string }) => {
        const result = peerDb.conversationRepository.readCodeTrail(input)
        if (!result) {
          return {
            ok: false as const,
            error: { code: 'NOT_FOUND' as const, message: 'Trail not found' },
          }
        }
        return { ok: true as const, value: result }
      },
      listCodeReviewDecisions: async (input: { sessionId: string; scopeKey: string }) => {
        const dbDecisions = peerDb.conversationRepository.listCodeReviewDecisions(input)
        return {
          ok: true as const,
          value: {
            sessionId: input.sessionId,
            scopeKey: input.scopeKey,
            decisions: remoteDecisions.filter((d) => d.scopeKey === input.scopeKey),
            unqueuedDraftCounts: dbDecisions.unqueuedDraftCounts,
          },
        }
      },
      setCodeReviewDecision: async (input: {
        sessionId: string
        scopeKey: string
        filePath: string
        hunkKeys: string[]
        decision: 'accepted' | 'rejected' | 'pending'
        baseHash: string | null
        modifiedHash: string | null
      }) => {
        for (const hunkKey of input.hunkKeys) {
          const existingIdx = remoteDecisions.findIndex(
            (d) =>
              d.scopeKey === input.scopeKey &&
              d.filePath === input.filePath &&
              d.hunkKey === hunkKey,
          )
          const row = {
            sessionId: input.sessionId,
            scopeKey: input.scopeKey,
            filePath: input.filePath,
            hunkKey,
            decision: input.decision,
            baseHash: input.baseHash,
            modifiedHash: input.modifiedHash,
            updatedAt: remoteNow,
          }
          if (existingIdx >= 0) remoteDecisions[existingIdx] = row
          else remoteDecisions.push(row)
        }
        return {
          ok: true as const,
          value: {
            sessionId: input.sessionId,
            scopeKey: input.scopeKey,
            filePath: input.filePath,
            decisions: remoteDecisions.filter(
              (d) => d.scopeKey === input.scopeKey && d.filePath === input.filePath,
            ),
          },
        }
      },
      listUniversalSkills: async (input: {
        scope?: string
        projectId?: string
        sessionId?: string
      }) => {
        const globalSkill = {
          origin: 'universal' as const,
          id: helperHash,
          scope: 'global' as const,
          name: 'host-global-e2e-skill',
          description: 'Host global skill streamed over E2EE',
          enabled: true,
          approved: true,
          contentHash: helperHash,
          hasScripts: false,
          files: ['SKILL.md'],
        }
        const projectSkill = {
          origin: 'universal' as const,
          id: appAfterHash,
          scope: 'project' as const,
          name: 'web-e2e-skill',
          description: 'Project skill streamed over E2EE',
          enabled: true,
          approved: true,
          contentHash: appAfterHash,
          hasScripts: false,
          files: ['SKILL.md'],
        }
        const matchesProject =
          input.projectId === remoteProjectId || input.sessionId === remoteSessionId
        const skills =
          input.scope === 'global'
            ? [globalSkill]
            : input.scope === 'project'
              ? matchesProject
                ? [projectSkill]
                : []
              : matchesProject
                ? [projectSkill, globalSkill]
                : [globalSkill]
        return {
          ok: true as const,
          value: {
            skills,
            nextOffset: null,
            totalCount: skills.length,
            generation: 'gen-1',
          },
        }
      },
      readUniversalSkillPreview: async (input: { scope?: string; name: string }) => ({
        ok: true as const,
        value: {
          status: 'available' as const,
          origin: 'universal' as const,
          scope: input.scope === 'global' ? ('global' as const) : ('project' as const),
          name: input.name,
          skillId: input.scope === 'global' ? helperHash : appAfterHash,
          content:
            input.scope === 'global'
              ? '# Host Global E2EE Skill\nGlobal skill preview content.\n'
              : '# Web E2EE Skill\nProject skill preview content.\n',
          contentHash: input.scope === 'global' ? helperHash : appAfterHash,
          updatedAt: remoteNow,
          hasScripts: false,
          approved: true,
          files: ['SKILL.md'],
          activeFile: 'SKILL.md',
          findings: [],
        },
      }),
      readSkillChangeProposal: async (input: { sessionId: string; proposalId: string }) => {
        const row = peerDb.pactSkillsRepository.getById(input.proposalId)
        if (!row || row.sessionId !== input.sessionId) {
          return {
            ok: false as const,
            error: { code: 'NOT_FOUND' as const, message: 'Proposal not found' },
          }
        }
        return {
          ok: true as const,
          value: {
            proposal: {
              id: row.id,
              sessionId: row.sessionId,
              runId: row.runId,
              scope: row.scope,
              projectId: row.projectId,
              name: row.name,
              operation: row.operation,
              expectedHash: row.expectedHash,
              proposedHash: row.proposedHash,
              status: row.status,
              failureReason: row.failureReason,
              createdAt: row.createdAt,
              expiresAt: row.expiresAt,
              resolvedAt: row.resolvedAt,
            },
            currentContent: null,
            proposedContent: row.proposedContent,
            findings: [],
            hasSupportingFiles: false,
          },
        }
      },
      resolveSkillChangeProposal: async (input: {
        sessionId: string
        proposalId: string
        decision: 'confirm' | 'decline'
      }) => {
        const row = peerDb.pactSkillsRepository.getById(input.proposalId)
        if (!row || row.sessionId !== input.sessionId) {
          return {
            ok: false as const,
            error: { code: 'NOT_FOUND' as const, message: 'Proposal not found' },
          }
        }
        if (input.decision === 'confirm') {
          const claimed = peerDb.pactSkillsRepository.claimApplying(row.id)
          if (!claimed) {
            return {
              ok: false as const,
              error: { code: 'CONFLICT' as const, message: 'Proposal is no longer pending' },
            }
          }
        }
        const settled = peerDb.pactSkillsRepository.settleProposal(
          row.id,
          input.decision === 'confirm' ? 'applied' : 'declined',
        )
        if (!settled) {
          return {
            ok: false as const,
            error: { code: 'CONFLICT' as const, message: 'Proposal is no longer pending' },
          }
        }
        return {
          ok: true as const,
          value: {
            proposal: {
              id: settled.id,
              sessionId: settled.sessionId,
              runId: settled.runId,
              scope: settled.scope,
              projectId: settled.projectId,
              name: settled.name,
              operation: settled.operation,
              expectedHash: settled.expectedHash,
              proposedHash: settled.proposedHash,
              status: settled.status,
              failureReason: settled.failureReason,
              createdAt: settled.createdAt,
              expiresAt: settled.expiresAt,
              resolvedAt: settled.resolvedAt,
            },
          },
        }
      },
    },
    {
      get(target, prop) {
        if (Reflect.has(target, prop)) return Reflect.get(target, prop)
        return async () => ({
          ok: false as const,
          error: { code: 'RUNTIME_UNAVAILABLE' as const, message: `stub:${String(prop)}` },
        })
      },
    },
  ) as unknown as UtilityProcessClient

  const memStorage: SecretStorageAdapter = {
    isEncryptionAvailable: () => true,
    encryptString: (t) => Buffer.from(t, 'utf8'),
    decryptString: (b) => b.toString('utf8'),
  }

  const peerHost = new RemoteHostService({
    userDataDir: peerDataDir,
    utilityClient: fakeRemoteUtility,
    secretStorage: memStorage,
    hostDeviceName: 'Pact-Mac-Host',
  })

  const context = await browser.newContext()
  const page = await context.newPage()

  try {
    // Enable real Desktop RemoteHostService against real @pact/remote-relay
    const hostRelaySaved = await peerHost.saveRelaySettings({
      relayUrl: relay.url,
      relayToken,
    })
    expect(hostRelaySaved.ok).toBe(true)
    const hostEnabled = peerHost.setHostEnabled(true)
    expect(hostEnabled.ok).toBe(true)
    await expect.poll(() => peerHost.getStatus().relayConnected, { timeout: 15_000 }).toBe(true)
    const hostTerminal = peerHost.setTerminalAccess('interactive')
    expect(hostTerminal.ok).toBe(true)

    // R07: token-protected relay /healthz omits rooms unauthenticated and includes metrics with valid token
    const anonRelayHealth: unknown = await (
      await fetch(`http://127.0.0.1:${String(relay.port)}/healthz`)
    ).json()
    expect(anonRelayHealth).toEqual({ ok: true, version: expect.any(Number) })
    const authedRelayHealth: unknown = await (
      await fetch(`http://127.0.0.1:${String(relay.port)}/healthz`, {
        headers: { 'X-Pact-Relay-Token': relayToken },
      })
    ).json()
    expect(authedRelayHealth).toMatchObject({ ok: true, rooms: 1 })

    // 1. Unauthenticated boot -> SignInView, reject wrong password, accept valid password
    const navResponse = await page.goto(webServer.url)
    expect(navResponse?.headers()['cross-origin-opener-policy']).toBe('same-origin')
    expect(navResponse?.headers()['referrer-policy']).toBe('no-referrer')
    await expect(page.getByRole('heading', { name: 'Sign in to Pact Web' })).toBeVisible()

    await page.getByLabel('Access password').fill('wrong-password')
    await page.getByRole('button', { name: 'Sign in' }).click()
    await expect(page.getByRole('alert')).toContainText('Incorrect password')

    await page.getByLabel('Access password').fill(webPassword)
    await page.getByRole('button', { name: 'Sign in' }).click()

    // Pure-remote Onboarding screen appears (no local workspace controls)
    await expect(
      page.getByRole('heading', { name: 'Connect to a remote Pact computer' }),
    ).toBeVisible()

    // 2. Service Worker registers cleanly & /api/auth/session bypasses SW cache
    const swAndSession = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready
      const res = await fetch('/api/auth/session', { credentials: 'same-origin' })
      return {
        swActive: Boolean(reg.active),
        sessionStatus: res.status,
        cacheControl: res.headers.get('cache-control'),
      }
    })
    expect(swAndSession.swActive).toBe(true)
    expect(swAndSession.sessionStatus).toBe(200)

    // 2b. PWA manifest, theme-color meta, and maskable/apple-touch icons are served cleanly
    const pwaAssets = await page.evaluate(async () => {
      const themeMeta = document.querySelector('meta[name="theme-color"]')?.getAttribute('content')
      const manifestRes = await fetch('/manifest.webmanifest')
      const manifest: unknown = await manifestRes.json()
      const iconChecks = await Promise.all(
        [
          '/icons/icon-192.png',
          '/icons/icon-512.png',
          '/icons/icon-maskable-192.png',
          '/icons/icon-maskable-512.png',
          '/icons/apple-touch-icon-180.png',
        ].map(async (src) => {
          const res = await fetch(src)
          const bytes = new Uint8Array(await res.arrayBuffer())
          const hasPngMagic =
            bytes.length >= 8 &&
            bytes[0] === 0x89 &&
            bytes[1] === 0x50 &&
            bytes[2] === 0x4e &&
            bytes[3] === 0x47
          return {
            src,
            status: res.status,
            contentType: res.headers.get('content-type'),
            hasPngMagic,
          }
        }),
      )
      return { themeMeta, manifestStatus: manifestRes.status, manifest, iconChecks }
    })
    expect(pwaAssets.themeMeta).toBe('#0f1720')
    expect(pwaAssets.manifestStatus).toBe(200)
    expect(pwaAssets.manifest).toMatchObject({
      theme_color: '#0f1720',
      background_color: '#0f1720',
      icons: [
        { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
        {
          src: '/icons/icon-maskable-192.png',
          sizes: '192x192',
          type: 'image/png',
          purpose: 'maskable',
        },
        {
          src: '/icons/icon-maskable-512.png',
          sizes: '512x512',
          type: 'image/png',
          purpose: 'maskable',
        },
      ],
    })
    for (const check of pwaAssets.iconChecks) {
      expect(check).toEqual({
        src: check.src,
        status: 200,
        contentType: 'image/png',
        hasPngMagic: true,
      })
    }
    expect(swAndSession.cacheControl).toContain('no-store')

    // 3. Configure Relay URL + Token (first-frame browser auth) & pair via SPAKE2 + 6-digit SAS
    await page.getByRole('button', { name: 'Configure relay & pair device' }).click()
    await expect(page.getByRole('heading', { name: 'Remote control' })).toBeVisible()
    // Host sharing card must stay hidden on Web; Web Session card must be visible
    await expect(page.getByText('Web session & app')).toBeVisible()
    await expect(page.getByText('Allow remote connections to this computer')).toHaveCount(0)

    await page.getByLabel('Relay URL (required)').fill(relay.url)
    await page.getByLabel('Access token (optional)').fill(relayToken)
    await page.getByRole('button', { name: 'Test & save' }).click()
    await expect(page.getByRole('button', { name: 'Add remote device' })).toBeEnabled({
      timeout: 15_000,
    })

    const pairStart = await peerHost.startPairing()
    expect(pairStart.ok).toBe(true)
    const pairCode = pairStart.ok ? pairStart.value.activePairing?.code : undefined
    expect(pairCode).toBeTruthy()

    await page.getByRole('button', { name: 'Add remote device' }).click()
    await page.getByPlaceholder('K7M9-482913').fill(pairCode!)
    await page.getByRole('button', { name: 'Connect' }).click()

    // Wait for SAS code on Web client and confirm on real Desktop RemoteHostService
    const addDialog = page.getByRole('dialog', { name: 'Add remote device' })
    await expect(addDialog.getByText('Confirm this 6-digit code on')).toBeVisible({
      timeout: 15_000,
    })
    const sasDigits = await page.evaluate(async () => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const status = await bridge.getRemoteControlStatus?.()
      return status?.ok ? (status.value.clientPairing?.sasCode ?? null) : null
    })
    expect(sasDigits).toMatch(/^\d{6}$/u)
    if (!sasDigits) throw new Error('Expected 6-digit SAS code')
    await expect(addDialog).toContainText(`${sasDigits.slice(0, 3)} ${sasDigits.slice(3)}`)
    await expect
      .poll(() => peerHost.getStatus().activePairing?.phase, { timeout: 15_000 })
      .toBe('verify_sas')

    const confirmRes = peerHost.confirmPairingSas(sasDigits)
    expect(confirmRes.ok).toBe(true)
    await expect(page.getByText('Added “Pact-Mac-Host” to your remote devices.')).toBeVisible({
      timeout: 15_000,
    })
    // Verify formal clientPlatform: 'web' persisted on authorized client record
    expect(peerHost.getStatus().authorizedClients[0]?.platform).toBe('web')
    await page.getByRole('button', { name: 'Done' }).click()

    // 4. Activate remote host, verify E2EE conversation, live stream patch, HTML sandbox CSP, leased blob image, and remote terminal
    const hostId = peerHost.getStatus().hostDeviceId!
    const activated = await page.evaluate(async (id) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const res = await bridge.activateRemoteHost?.({ hostId: id })
      return Boolean(res?.ok)
    }, hostId)
    expect(activated).toBe(true)

    // Exit settings back to workspace
    await page.getByRole('button', { name: 'Back to app' }).click()

    await expect(page.getByText('Web E2EE Audit Session')).toBeVisible({ timeout: 15_000 })
    await page.getByText('Web E2EE Audit Session').click()
    await expect(page.getByText('E2EE_WEB_HYDRATED_REPLY_OK')).toBeVisible({ timeout: 15_000 })

    // Verify sandbox iframe renders HTML cleanly via /__pact_sandbox/frame with opaque origin and sandbox isolation
    const sandboxFrame = page.locator('iframe[src="/__pact_sandbox/frame"]').first()
    await expect(sandboxFrame).toBeVisible({ timeout: 15_000 })
    const sandboxAttr = await sandboxFrame.getAttribute('sandbox')
    expect(sandboxAttr).toContain('allow-scripts')
    expect(sandboxAttr).not.toContain('allow-same-origin')
    const frame = sandboxFrame.contentFrame()
    await expect(frame.locator('#sandbox-probe')).toHaveText('SANDBOX_HTML_RENDERED_OK', {
      timeout: 15_000,
    })
    await expect(frame.locator('#sandbox-origin')).toHaveText('null', {
      timeout: 15_000,
    })

    // Verify live E2EE push stream from Host reaches Web immediately
    const preLive = peerDb.conversationRepository.readPage({
      sessionId: remoteSessionId,
      scope: 'messages',
    })
    const liveRun = peerDb.conversationRepository.beginRun({
      sessionId: remoteSessionId,
      clientMessageId: randomUUID(),
      content: 'Live push test',
      expectedCommentsRevision: preLive.scope === 'messages' ? preLive.header.commentsRevision : 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    })
    peerPatchListener?.(liveRun.patch, false)
    const startedPatch = peerDb.conversationRepository.applyEvent(remoteSessionId, liveRun.run.id, {
      type: 'turn.started',
      agentId: 'codex',
      turnId: 'web-e2e-turn-2',
    })
    peerPatchListener?.(startedPatch, false)
    const livePatch = peerDb.conversationRepository.applyEvent(remoteSessionId, liveRun.run.id, {
      type: 'text.completed',
      agentId: 'codex',
      turnId: 'web-e2e-turn-2',
      outputId: 'web-e2e-out-2',
      text: 'LIVE_E2EE_STREAM_PUSH_OK',
    })
    peerPatchListener?.(livePatch, false)
    const liveDonePatch = peerDb.conversationRepository.applyEvent(
      remoteSessionId,
      liveRun.run.id,
      {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: 'web-e2e-turn-2',
        outcome: 'completed',
      },
    )
    peerPatchListener?.(liveDonePatch, false)
    peerDb.conversationRepository.recordNativeEffects(liveRun.run.id, 'settled')
    await expect(page.getByText('LIVE_E2EE_STREAM_PUSH_OK')).toBeVisible({ timeout: 15_000 })

    // Verify > 256 KiB remote image streams over project-image.chunk.request into a leased blob: URL + terminal output
    const mediaAndTerminal = await page.evaluate(
      async ({ sessionId, projectId }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const imgRes = await bridge.readProjectImage?.({
          sessionId,
          path: 'diagram-large.png',
        })
        const termList = await bridge.listTerminals({ projectId })
        const termId = termList.ok ? termList.value.terminals[0]?.id : undefined
        const termView = termId
          ? await bridge.readRemoteTerminalView?.({ projectId, terminalId: termId })
          : undefined
        if (imgRes?.ok && imgRes.value.mediaLease?.resourceId) {
          bridge.releaseProjectImageLease?.(imgRes.value.mediaLease.resourceId)
        }
        return {
          imgOk: Boolean(imgRes?.ok),
          imgError: imgRes && !imgRes.ok ? imgRes.error : undefined,
          mediaUrl: imgRes?.ok ? imgRes.value.mediaUrl : undefined,
          leaseKind: imgRes?.ok ? imgRes.value.mediaLease?.kind : undefined,
          residentBytes: imgRes?.ok ? imgRes.value.mediaLease?.residentBytes : 0,
          terminalText:
            termView?.ok && termView.value.kind === 'snapshot' ? termView.value.text : '',
        }
      },
      { sessionId: remoteSessionId, projectId: remoteProjectId },
    )
    expect(mediaAndTerminal.imgError).toBeUndefined()
    expect(mediaAndTerminal.imgOk).toBe(true)
    expect(mediaAndTerminal.mediaUrl).toMatch(/^blob:http:\/\/127\.0\.0\.1:/u)
    expect(mediaAndTerminal.leaseKind).toBe('leased')
    expect(mediaAndTerminal.residentBytes).toBeGreaterThan(300 * 1024)
    expect(mediaAndTerminal.terminalText).toContain('REMOTE_TERMINAL_E2EE_OUTPUT_OK')

    // 4b. Verify Host Global + Project Universal Skills read/preview + proposal confirm + local-only rejection + Code Lens & Code Trail over real E2EE
    const skillsAndDir = await page.evaluate(
      async ({ sessionId, projectId }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const listed = await bridge.listUniversalSkills({ scope: 'all', projectId })
        const preview = await bridge.readUniversalSkillPreview({
          scope: 'project',
          projectId,
          name: 'web-e2e-skill',
          activeFile: 'SKILL.md',
          requestId: crypto.randomUUID(),
        })
        const globalPreview = await bridge.readUniversalSkillPreview({
          scope: 'global',
          name: 'host-global-e2e-skill',
          activeFile: 'SKILL.md',
          requestId: crypto.randomUUID(),
        })
        const blockedDelete = await bridge.deleteUniversalSkill({
          scope: 'global',
          name: 'web-e2e-skill',
        })
        const dir = await bridge.listProjectDirectory?.({ sessionId, relativePath: '' })
        return {
          skillNames: listed.ok ? listed.value.skills.map((s) => `${s.scope}:${s.name}`) : [],
          previewText: preview.ok ? preview.value.content : '',
          globalPreviewText: globalPreview.ok ? globalPreview.value.content : '',
          blockedCode: blockedDelete.ok ? null : blockedDelete.error.code,
          rootEntries: dir?.ok ? dir.value.entries.map((e) => e.name) : [],
        }
      },
      { sessionId: remoteSessionId, projectId: remoteProjectId },
    )
    expect(skillsAndDir.skillNames).toEqual([
      'project:web-e2e-skill',
      'global:host-global-e2e-skill',
    ])
    expect(skillsAndDir.previewText).toContain('Project skill preview content.')
    expect(skillsAndDir.globalPreviewText).toContain('Global skill preview content.')
    expect(skillsAndDir.blockedCode).toBe('PERMISSION_DENIED')
    expect(skillsAndDir.rootEntries).toEqual(['src'])

    // Verify real SkillProposalCard renders over E2EE, opens Details modal, and confirms cleanly
    const proposalCard = page.locator(`[data-pact-skill-proposal-id="${remoteProposalId}"]`)
    await expect(proposalCard).toBeVisible({ timeout: 15_000 })
    await proposalCard.getByRole('button', { name: 'View details' }).click()
    const proposalDialog = page.getByRole('dialog')
    await expect(proposalDialog).toBeVisible({ timeout: 15_000 })
    await expect(proposalDialog).toContainText('Confirmed over E2EE.')
    await proposalDialog.getByRole('button', { name: 'Confirm & save' }).click()
    await expect(proposalDialog).toHaveCount(0, { timeout: 15_000 })
    await expect(proposalCard).toHaveAttribute('data-pact-skill-proposal-status', 'applied', {
      timeout: 15_000,
    })

    // 4c. Verify Session Settings Pinned Skills save, SQLite persistence, reload, and clear over real E2EE (R01-R04)
    await page.getByRole('button', { name: 'Session settings', exact: true }).click()
    const leadPinnedField = page.locator(
      `[data-pact-pinned-skills-field="session-${remoteSessionId}-lead"]`,
    )
    await expect(leadPinnedField).toBeVisible({ timeout: 15_000 })
    await expect(leadPinnedField).toContainText('0 / 8')
    await leadPinnedField.getByRole('button', { name: 'Pin skill' }).click()
    await leadPinnedField.getByRole('button', { name: /host-global-e2e-skill/ }).click()
    await expect(leadPinnedField).toContainText('1 / 8')

    // Also pin a project skill on Chief Advisor role
    const sessionSettingsRegion = page.getByRole('region', { name: 'Session settings' })
    await sessionSettingsRegion.getByRole('button', { name: 'Edit', exact: true }).first().click()
    const rolePinnedField = page.locator('[data-pact-pinned-skills-field$="-role"]')
    await expect(rolePinnedField).toBeVisible({ timeout: 15_000 })
    await rolePinnedField.getByRole('button', { name: 'Pin skill' }).click()
    await rolePinnedField.getByRole('button', { name: /web-e2e-skill/ }).click()
    await expect(rolePinnedField).toContainText('1 / 8')
    await page.getByRole('button', { name: 'Save role', exact: true }).click()

    await page.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(page.getByText('Up to date')).toBeVisible({ timeout: 15_000 })
    await expect(leadPinnedField).toContainText('1 / 8')
    await expect(leadPinnedField).toContainText('host-global-e2e-skill')

    const persistedAfterPin = peerDb.sessionRepository.find(remoteSessionId)
    expect(persistedAfterPin?.settings.lead.pinnedSkills).toEqual([
      { scope: 'global', name: 'host-global-e2e-skill' },
    ])
    expect(persistedAfterPin?.settings.roles[0]?.pinnedSkills).toEqual([
      { scope: 'project', name: 'web-e2e-skill' },
    ])

    // Close & reopen Session settings to verify live remote reload keeps pinned skills
    await page.getByRole('button', { name: 'Close Session settings', exact: true }).click()
    await expect(leadPinnedField).toHaveCount(0)
    await page.getByRole('button', { name: 'Session settings', exact: true }).click()
    await expect(leadPinnedField).toBeVisible({ timeout: 15_000 })
    await expect(leadPinnedField).toContainText('1 / 8')
    await expect(leadPinnedField).toContainText('host-global-e2e-skill')

    // Unpin Lead skill and save -> clears back to 0 / 8 in UI and SQLite
    await leadPinnedField.getByRole('button', { name: 'Unpin skill host-global-e2e-skill' }).click()
    await page.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(page.getByText('Up to date')).toBeVisible({ timeout: 15_000 })
    await expect(leadPinnedField).toContainText('0 / 8')
    const persistedAfterUnpin = peerDb.sessionRepository.find(remoteSessionId)
    expect(persistedAfterUnpin?.settings.lead.pinnedSkills).toBeUndefined()
    await page.getByRole('button', { name: 'Close Session settings', exact: true }).click()
    await expect(leadPinnedField).toHaveCount(0)

    // Verify CodeTrailCard layout at 660px and 375px narrow widths: long nested path + 5-digit line never crushes title or clips :line
    const assertTrailCardLayoutAtWidth = async (width: number) => {
      await page.setViewportSize({ width, height: 900 })
      const trailCard = page.locator(`[data-pact-code-trail-card="${remoteTrailId}"]`)
      const trailStartBtnCheck = page.locator(`[data-pact-code-trail-start="${remoteTrailId}"]`)
      await expect(trailStartBtnCheck).toBeVisible({ timeout: 15_000 })
      const longStepTitle = page.locator(`[data-pact-code-trail-step-title="${remoteStep3Id}"]`)
      const longStepPath = page.locator(`[data-pact-code-trail-step-path="${remoteStep3Id}"]`)
      const [trailCardBox, trailTitleBox, trailPathBox] = await Promise.all([
        trailCard.boundingBox(),
        longStepTitle.boundingBox(),
        longStepPath.boundingBox(),
      ])
      expect(trailCardBox).not.toBeNull()
      expect(trailTitleBox).not.toBeNull()
      expect(trailPathBox).not.toBeNull()
      expect(trailTitleBox!.width).toBeGreaterThan(140)
      expect(trailPathBox!.x + trailPathBox!.width).toBeLessThanOrEqual(
        trailCardBox!.x + trailCardBox!.width + 0.5,
      )
      const pathOverflow = await longStepPath.evaluate((el) => el.scrollWidth - el.clientWidth)
      expect(pathOverflow).toBeLessThanOrEqual(1)
      expect(await longStepPath.textContent()).toContain(
        'main-activity-timeline.component.ts:12345',
      )
    }
    await assertTrailCardLayoutAtWidth(660)
    await assertTrailCardLayoutAtWidth(375)
    const trailStartBtn = page.locator(`[data-pact-code-trail-start="${remoteTrailId}"]`)
    await page.setViewportSize({ width: 1440, height: 900 })

    // Click real Code Trail Card rendered in conversation -> launches Code Lens Workbench + Code Trail walkthrough
    await trailStartBtn.click()
    await expect(page.locator('[data-pact-code-review-workbench]')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator(`[data-pact-code-trail-callout="${remoteStep1Id}"]`)).toBeVisible({
      timeout: 15_000,
    })

    // Verify no stray floating "Add comment" pill appears on programmatic Code Trail open
    await expect(page.locator('button', { hasText: 'Add comment' })).toHaveCount(0)

    // Code Trail inline Ask -> Save draft -> Send feedback -> live Thinking dots -> streaming Markdown -> manual collapse respected -> complete + file link
    await page.locator('[data-pact-code-trail-ask]').click()
    const askTextarea = page.locator('[data-pact-inline-comment-textarea]')
    await expect(askTextarea).toBeVisible({ timeout: 15_000 })
    await askTextarea.fill('Does greet handle empty names?')
    await page.locator('[data-pact-inline-comment-save]').click()
    await expect(askTextarea).toHaveCount(0)

    await page.locator('[data-pact-cr-send-feedback-btn]').click()
    await page.locator('[data-pact-cr-feedback-submit]').click()
    await expect.poll(() => sentFollowUpRuns.length, { timeout: 15_000 }).toBe(1)

    const qaToggle = page.locator('[data-pact-code-trail-qa-toggle]').first()
    await expect(qaToggle).toHaveAttribute('aria-expanded', 'true', { timeout: 15_000 })
    await expect(page.locator('[data-pact-code-trail-qa-loading]').first()).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.locator('[data-pact-code-trail-qa-status="thinking"]')).toBeVisible()

    // Stream live Markdown delta over E2EE WebSocket and verify real-time rendering
    const followUp1 = sentFollowUpRuns[0]!
    const followUpTurnId = 'web-e2e-trail-ask-1'
    const followUpOutputId = 'web-e2e-trail-ask-out-1'
    peerPatchListener?.(
      peerDb.conversationRepository.applyEvent(remoteSessionId, followUp1.runId, {
        type: 'turn.started',
        agentId: 'codex',
        turnId: followUpTurnId,
      }),
      false,
    )
    const part1 =
      '**Yes**, `greet()` handles empty names.\n\n- Template literal stays safe\n- See [helper.ts](src/helper.ts#L1)'
    peerPatchListener?.(
      peerDb.conversationRepository.applyEvent(remoteSessionId, followUp1.runId, {
        type: 'text.delta',
        agentId: 'codex',
        turnId: followUpTurnId,
        outputId: followUpOutputId,
        text: part1,
      }),
      false,
    )
    const qaBody = page.locator('[data-pact-code-trail-qa-body]').first()
    await expect(page.locator('[data-pact-code-trail-qa-status="streaming"]')).toBeVisible({
      timeout: 15_000,
    })
    await expect(qaBody.locator('strong')).toHaveText('Yes')
    await expect(qaBody.locator('code')).toHaveText('greet()')
    await expect(qaBody.locator('li')).toHaveCount(2)

    // Manual collapse must stay collapsed across subsequent streaming chunks while header shows quiet live dot
    await qaToggle.click()
    await expect(qaToggle).toHaveAttribute('aria-expanded', 'false')
    const part2 = '\n\n```ts\nexport const ok = true\n```'
    peerPatchListener?.(
      peerDb.conversationRepository.applyEvent(remoteSessionId, followUp1.runId, {
        type: 'text.delta',
        agentId: 'codex',
        turnId: followUpTurnId,
        outputId: followUpOutputId,
        text: part2,
      }),
      false,
    )
    await expect(qaToggle).toHaveAttribute('aria-expanded', 'false')
    await expect(page.locator('[data-pact-code-trail-qa-live-dot]').first()).toBeVisible()

    // Re-expand and complete the stream -> live dot clears and Markdown code block + file link work
    await qaToggle.click()
    await expect(qaToggle).toHaveAttribute('aria-expanded', 'true')
    peerPatchListener?.(
      peerDb.conversationRepository.applyEvent(remoteSessionId, followUp1.runId, {
        type: 'text.completed',
        agentId: 'codex',
        turnId: followUpTurnId,
        outputId: followUpOutputId,
        text: part1 + part2,
      }),
      false,
    )
    peerPatchListener?.(
      peerDb.conversationRepository.applyEvent(remoteSessionId, followUp1.runId, {
        type: 'turn.completed',
        agentId: 'codex',
        turnId: followUpTurnId,
        outcome: 'completed',
      }),
      false,
    )
    await expect(page.locator('[data-pact-code-trail-qa-status="complete"]')).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.locator('[data-pact-code-trail-qa-live-dot]')).toHaveCount(0)
    await expect(qaBody.locator('pre')).toContainText('export const ok = true')
    // Verify rendered callout height stays within the 540px Monaco ViewZone ceiling (Review Finding 3)
    const calloutBox = await page
      .locator(`[data-pact-code-trail-callout="${remoteStep1Id}"]`)
      .boundingBox()
    expect(calloutBox).not.toBeNull()
    expect(calloutBox!.height + 16).toBeLessThanOrEqual(540.5)
    // Click Markdown file link inside Q&A reply -> navigates directly to src/helper.ts in Code Lens, then return to step 1 and close the extra tab
    await qaBody.getByRole('button', { name: 'helper.ts' }).click()
    await expect(page.locator('[data-pact-cr-active-path]')).toContainText('src/helper.ts', {
      timeout: 15_000,
    })
    await page.locator('[data-pact-code-trail-return-btn]').click()
    await expect(page.locator(`[data-pact-code-trail-callout="${remoteStep1Id}"]`)).toBeVisible({
      timeout: 15_000,
    })
    await page.getByRole('button', { name: 'Close helper.ts' }).click()

    // Verify mobile (< 700px) responsive layout in Real Chrome: no clipping, single-tab collapsed, drawer scope switcher, and direct Back to Chat
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(page.locator('[data-pact-cr-explorer-badge]')).toHaveText('1', { timeout: 15_000 })
    await expect(page.locator('[data-pact-cr-history-back]')).toHaveCount(0)
    await expect(page.locator('button', { hasText: 'Add comment' })).toHaveCount(0)

    const mobileSelectors = [
      '[data-pact-cr-back-to-chat]',
      '[data-pact-cr-send-feedback-btn]',
      '[data-pact-cr-active-path]',
      '[data-pact-cr-reject-file]',
      '[data-pact-cr-accept-file]',
      `[data-pact-code-trail-callout="${remoteStep1Id}"]`,
    ]
    const mobileBoxes = await Promise.all(
      mobileSelectors.map(async (selector) => ({
        selector,
        box: await page.locator(selector).boundingBox(),
      })),
    )
    const boxBySelector = new Map<string, { x: number; y: number; width: number; height: number }>()
    for (const { selector, box } of mobileBoxes) {
      expect(box, `expected visible boundingBox for ${selector}`).not.toBeNull()
      if (!box) throw new Error(`Missing boundingBox for ${selector}`)
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(390.5)
      boxBySelector.set(selector, box)
    }
    const backBox = boxBySelector.get('[data-pact-cr-back-to-chat]')!
    const sendBox = boxBySelector.get('[data-pact-cr-send-feedback-btn]')!
    const pathBox = boxBySelector.get('[data-pact-cr-active-path]')!
    const acceptBox = boxBySelector.get('[data-pact-cr-accept-file]')!
    expect(backBox.x + backBox.width).toBeLessThanOrEqual(sendBox.x)
    expect(acceptBox.y).toBeGreaterThanOrEqual(pathBox.y + pathBox.height)

    // Open mobile Explorer drawer and confirm unique scope switcher lives inside drawer
    await page.locator('[data-pact-cr-explorer-toggle]').click()
    await expect(page.locator('[data-pact-cr-explorer-drawer]')).toBeVisible({ timeout: 15_000 })
    await expect(page.locator('[data-pact-cr-scope="uncommitted"]')).toHaveCount(1)
    await expect(
      page.locator('[data-pact-cr-explorer-drawer] [data-pact-cr-scope="uncommitted"]'),
    ).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(page.locator('[data-pact-cr-explorer-drawer]')).toHaveCount(0)

    // Accept changed file in Code Lens at 390x844 -> persists decision via E2EE setCodeReviewDecision
    const acceptFileBtn = page.locator('[data-pact-cr-accept-file]')
    await expect(acceptFileBtn).toBeEnabled({ timeout: 15_000 })
    await acceptFileBtn.click()
    await expect
      .poll(
        () => remoteDecisions.some((d) => d.filePath === 'src/app.ts' && d.decision === 'accepted'),
        {
          timeout: 15_000,
        },
      )
      .toBe(true)

    // Advance Code Trail step 1 -> step 2 (src/helper.ts) at 390x844
    await page.locator('[data-pact-code-trail-next]').click()
    await expect(page.locator(`[data-pact-code-trail-callout="${remoteStep2Id}"]`)).toBeVisible({
      timeout: 15_000,
    })

    // Exit Code Lens back to Chat cleanly directly at 390x844, then restore Desktop viewport
    await page.locator('[data-pact-cr-back-to-chat]').click()
    await expect(page.locator('[data-pact-code-review-workbench]')).toHaveCount(0)
    await page.setViewportSize({ width: 1440, height: 900 })
    // R06: sessionIssues.leadDelivery from today's dev contract renders without remote schema mismatch
    await expect(page.getByTestId('remote-version-mismatch-notice')).toHaveCount(0)

    // 4z. R02: Restart Pact Web server with the same sessionFile & passwordHash -> open tab keeps CSRF continuity & reload stays signed in
    const preRestartSession = await page.evaluate(async () => {
      const res = await fetch('/api/auth/session', { credentials: 'same-origin' })
      const body: unknown = await res.json()
      const csrfToken =
        body &&
        typeof body === 'object' &&
        'csrfToken' in body &&
        typeof body.csrfToken === 'string'
          ? body.csrfToken
          : ''
      return { status: res.status, csrfToken }
    })
    expect(preRestartSession.status).toBe(200)
    expect(preRestartSession.csrfToken.length).toBeGreaterThan(20)
    const restartPort = webServer.port
    await webServer.close()
    webServer = await createPactWebServer(
      resolveWebServerConfig(
        {},
        {
          host: '127.0.0.1',
          port: restartPort,
          authMode: 'password',
          passwordHash,
          sessionFile: webSessionFile,
          staticDir: webClientDistDir,
        },
      ),
    )
    const postRestartContinuity = await page.evaluate(async (csrfToken) => {
      const actRes = await fetch('/api/auth/activity', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'X-Pact-Csrf': csrfToken },
      })
      const sessRes = await fetch('/api/auth/session', { credentials: 'same-origin' })
      const sessBody: unknown = await sessRes.json()
      const nextCsrfToken =
        sessBody &&
        typeof sessBody === 'object' &&
        'csrfToken' in sessBody &&
        typeof sessBody.csrfToken === 'string'
          ? sessBody.csrfToken
          : ''
      return {
        activityStatus: actRes.status,
        sessionStatus: sessRes.status,
        csrfToken: nextCsrfToken,
      }
    }, preRestartSession.csrfToken)
    expect(postRestartContinuity.activityStatus).toBe(200)
    expect(postRestartContinuity.sessionStatus).toBe(200)
    expect(postRestartContinuity.csrfToken).toBe(preRestartSession.csrfToken)
    await page.reload()
    await expect(page.getByText('Web E2EE Audit Session')).toBeVisible({ timeout: 15_000 })
    await expect(page.getByRole('heading', { name: 'Sign in to Pact Web' })).toHaveCount(0)
    await expect(page.getByTestId('remote-version-mismatch-notice')).toHaveCount(0)

    // 5. Multi-tab Web Locks takeover: second tab blocked -> "Use here instead" -> Tab 2 active, Tab 1 blocked
    const page2 = await context.newPage()
    await page2.goto(webServer.url)
    await expect(
      page2.getByRole('heading', { name: 'Pact Web is active in another tab' }),
    ).toBeVisible({
      timeout: 15_000,
    })
    await page2.getByRole('button', { name: 'Use here instead' }).click()
    await expect(
      page.getByRole('heading', { name: 'Pact Web is active in another tab' }),
    ).toBeVisible({
      timeout: 15_000,
    })
    await expect(page2.getByText('Web E2EE Audit Session')).toBeVisible({ timeout: 15_000 })

    // 6. Sign out from Tab 2 -> both tabs reset to SignInView and /api/auth/session returns 401
    // Capture the active session cookie BEFORE sign-out so we can replay it after restart (R03).
    const preSignOutCookies = await context.cookies(webServer.url)
    const activeSessionCookie = preSignOutCookies.find(
      (cookie) => cookie.name === 'pact_session' || cookie.name === '__Host-pact_session',
    )
    expect(activeSessionCookie?.value.length ?? 0).toBeGreaterThan(20)

    await page2.evaluate(async () => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      await bridge.webSession?.signOut()
    })
    await expect(page2.getByRole('heading', { name: 'Sign in to Pact Web' })).toBeVisible({
      timeout: 15_000,
    })
    await expect(page.getByRole('heading', { name: 'Sign in to Pact Web' })).toBeVisible({
      timeout: 15_000,
    })
    const afterSignOutStatus = await page2.evaluate(async () => {
      const res = await fetch('/api/auth/session', { credentials: 'same-origin' })
      return res.status
    })
    expect(afterSignOutStatus).toBe(401)

    // R03: Restart server after sign-out -> replaying the pre-sign-out cookie MUST still return 401
    const postLogoutPort = webServer.port
    await webServer.close()
    webServer = await createPactWebServer(
      resolveWebServerConfig(
        {},
        {
          host: '127.0.0.1',
          port: postLogoutPort,
          authMode: 'password',
          passwordHash,
          sessionFile: webSessionFile,
          staticDir: webClientDistDir,
        },
      ),
    )
    const replayedAfterRestart = await fetch(`${webServer.url}/api/auth/session`, {
      headers: {
        Cookie: `${activeSessionCookie!.name}=${activeSessionCookie!.value}`,
      },
    })
    expect(replayedAfterRestart.status).toBe(401)
    await page2.close()
  } finally {
    await context.close()
    peerHost.dispose()
    peerDb.close()
    await relay.close()
    await webServer.close()
    await rm(peerDataDir, { recursive: true, force: true })
  }
})
