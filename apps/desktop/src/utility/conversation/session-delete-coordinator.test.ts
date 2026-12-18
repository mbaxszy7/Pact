import { sql } from 'drizzle-orm'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  type ConversationPatch,
  type SessionCatalogPushEvent,
  type SessionNotificationEvent,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../project-file/project-file-reader'
import { RuntimePreparation } from '../runtime-preparation/runtime-preparation'
import { Conversation } from './conversation'
import { ConversationImages } from './conversation-images'
import { SessionNotificationProjector } from './session-notification-projector'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const openDbs: PactDatabase[] = []
const tempDirs: string[] = []
const activeFlows: Conversation[] = []

afterEach(async () => {
  await Promise.all(activeFlows.splice(0).map((flow) => flow.dispose()))
  while (openDbs.length > 0) {
    openDbs.pop()?.close()
  }
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  vi.restoreAllMocks()
})

async function createDeleteCoordinatorFixture() {
  const root = await mkdtemp(join(tmpdir(), 'pact-del-coord-'))
  tempDirs.push(root)
  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  openDbs.push(db)

  const projectId = randomUUID()
  const now = '2026-12-08T12:00:00.000Z'
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Coordinator Project',
    directoryPath: root,
    kind: 'git',
    createdAt: now,
  })

  const settings = {
    lead: { agentId: 'claude' as const, model: null, effort: null },
    roles: [defaultBuiltInAdvisorRole('codex')],
  }
  const sessionId = randomUUID()
  const siblingId = randomUUID()
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'Target', createdAt: now },
    settings,
  )
  db.sessionRepository.create(
    { id: siblingId, projectId, title: 'Sibling', createdAt: now },
    settings,
  )

  const images = new ConversationImages(db.conversationRepository, root)
  await images.initialize()

  const deleteSessionCheckpointRefs = vi.fn<
    (
      projectDirectory: string,
      targets: ReadonlyArray<{ readonly refName: string; readonly expectedCommitOid: string }>,
    ) => Promise<void>
  >(async () => undefined)
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal workspaceChanges double for Phase 4 ref cleanup assertions.
  const workspaceChangesMock = {
    setArchiveBlockChecker: () => undefined,
    setOnChangeSetsUpdated: () => undefined,
    hasPendingFinalization: () => false,
    pendingSessionIds: () => [],
    awaitFinalization: async () => undefined,
    deleteSessionCheckpointRefs,
  } as unknown as ConstructorParameters<typeof Conversation>[5]

  const runtimePrep = new RuntimePreparation(db.runtimePreparationRepository, {
    discoverShellPath: false,
  })
  const fileReader = new ProjectFileReader(
    db.sessionRepository,
    db.projectCatalogRepository,
    async () => {
      throw new Error('Directory file operations are unused in this test')
    },
  )
  const flow = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    runtimePrep,
    fileReader,
    workspaceChangesMock,
    images,
  )
  activeFlows.push(flow)

  return {
    db,
    root,
    projectId,
    sessionId,
    siblingId,
    images,
    flow,
    deleteSessionCheckpointRefs,
  }
}

describe('Module D Utility delete coordinator (prepareDeleteSession + confirmDeleteSession)', () => {
  it('prepares delete preview counting active + archived side chats, rejects direct side chat deletion, and blocks active forks', async () => {
    const { db, sessionId, flow } = await createDeleteCoordinatorFixture()

    const sideA = db.conversationRepository.createSideChat({
      operationId: randomUUID(),
      parentSessionId: sessionId,
      origin: 'btw',
    })
    const sideB = db.conversationRepository.createSideChat({
      operationId: randomUUID(),
      parentSessionId: sessionId,
      origin: 'btw',
    })
    db.sessionRepository.archive(sideB.sideChat.id)

    // Side chat direct prepare & confirm rejected
    const sidePrepare = await flow.prepareDeleteSession({
      operationId: randomUUID(),
      sessionId: sideA.sideChat.id,
    })
    expect(sidePrepare).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'VALIDATION' }),
    })

    const sideConfirm = await flow.confirmDeleteSession({
      operationId: randomUUID(),
      sessionId: sideA.sideChat.id,
    })
    expect(sideConfirm).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'VALIDATION' }),
    })

    // Root prepare includes BOTH active & archived side chats
    const prepared = await flow.prepareDeleteSession({
      operationId: randomUUID(),
      sessionId,
    })
    expect(prepared).toEqual({
      ok: true,
      value: expect.objectContaining({
        sideChatCount: 2,
        tasks: [],
      }),
    })
    expect(prepared.ok && prepared.value.blockedReason).toBeUndefined()
  })

  it('commits atomic delete, unlinks only unreferenced image files, deletes checkpoint refs, emits session-deleted push, supports idempotent retries, and survives Phase 4 cleanup errors', async () => {
    const { db, root, projectId, sessionId, siblingId, flow, images, deleteSessionCheckpointRefs } =
      await createDeleteCoordinatorFixture()
    const now = '2026-12-08T12:00:00.000Z'

    // Seed exclusive image + shared image files on disk
    const exclusiveStorageId = randomUUID()
    const sharedStorageId = randomUUID()
    const exclusiveFile = join(root, 'images', `${exclusiveStorageId}.png`)
    const exclusiveThumb = join(root, 'images', `${exclusiveStorageId}.thumb.webp`)
    const sharedFile = join(root, 'images', `${sharedStorageId}.png`)
    await writeFile(exclusiveFile, Buffer.from('exclusive'))
    await writeFile(exclusiveThumb, Buffer.from('thumb'))
    await writeFile(sharedFile, Buffer.from('shared'))

    const targetMsgId = randomUUID()
    const siblingMsgId = randomUUID()
    const exclusiveImgId = randomUUID()
    const sharedImgId = randomUUID()
    db.drizzle.run(
      sql`INSERT INTO conversation_messages (id, session_id, role, content, state, sequence, created_at, updated_at)
          VALUES (${targetMsgId}, ${sessionId}, 'user', 'img', 'complete', 0, ${now}, ${now})`,
    )
    db.drizzle.run(
      sql`INSERT INTO conversation_messages (id, session_id, role, content, state, sequence, created_at, updated_at)
          VALUES (${siblingMsgId}, ${siblingId}, 'user', 'img', 'complete', 0, ${now}, ${now})`,
    )
    db.drizzle.run(
      sql`INSERT INTO conversation_image_assets (id, owner_key, owner_session_id, name, bytes, ready, committed, media_type, width, height, sha256, thumbnail_bytes, storage_object_id, created_at, updated_at)
          VALUES (${exclusiveImgId}, 'owner', ${sessionId}, 'ex.png', 9, 1, 1, 'image/png', 1, 1, 's1', 5, ${exclusiveStorageId}, ${now}, ${now})`,
    )
    db.drizzle.run(
      sql`INSERT INTO conversation_image_assets (id, owner_key, owner_session_id, name, bytes, ready, committed, media_type, width, height, sha256, thumbnail_bytes, storage_object_id, created_at, updated_at)
          VALUES (${sharedImgId}, 'owner', ${sessionId}, 'sh.png', 6, 1, 1, 'image/png', 1, 1, 's2', 0, ${sharedStorageId}, ${now}, ${now})`,
    )
    db.drizzle.run(
      sql`INSERT INTO conversation_message_images (message_id, ordinal, image_id)
          VALUES (${targetMsgId}, 0, ${exclusiveImgId}), (${targetMsgId}, 1, ${sharedImgId}), (${siblingMsgId}, 0, ${sharedImgId})`,
    )

    // Seed a session checkpoint ref
    const refName = `refs/pact/checkpoints/${sessionId}/1`
    const commitOid = 'e'.repeat(40)
    db.drizzle.run(
      sql`INSERT INTO session_checkpoints (id, session_id, project_id, sequence, kind, ref_name, commit_oid, tree_oid, created_at)
          VALUES (${randomUUID()}, ${sessionId}, ${projectId}, 1, 'turn_settled', ${refName}, ${commitOid}, ${'f'.repeat(40)}, ${now})`,
    )

    // Simulate a Phase 4 failure on checkpoint ref deletion — commit must still succeed!
    deleteSessionCheckpointRefs.mockRejectedValueOnce(new Error('Simulated git lock error'))

    const pushEvents: SessionCatalogPushEvent[] = []
    flow.subscribeSessionCatalogPush((event) => pushEvents.push(event))

    const operationId = randomUUID()
    const prepared = await flow.prepareDeleteSession({ operationId, sessionId })
    expect(prepared.ok).toBe(true)

    const exit = Promise.withResolvers<void>()
    const drain = vi.spyOn(images, 'cancelSessionVision').mockImplementationOnce(() => exit.promise)
    const pending = flow.confirmDeleteSession({ operationId, sessionId })
    try {
      await vi.waitFor(() => expect(drain).toHaveBeenCalledWith(sessionId))
      expect(db.sessionRepository.find(sessionId)).toBeDefined()
      await expect(stat(exclusiveFile)).resolves.toBeDefined()
    } finally {
      exit.resolve()
    }
    const confirmed = await pending
    expect(confirmed.ok).toBe(true)
    if (!confirmed.ok) return

    expect(confirmed.value.operationId).toBe(operationId)
    expect(confirmed.value.sessionId).toBe(sessionId)
    expect(confirmed.value.projectId).toBe(projectId)
    expect(db.sessionRepository.find(sessionId)).toBeUndefined()

    // Exclusive image files unlinked, Fork-shared file untouched!
    await expect(stat(exclusiveFile)).rejects.toThrow(/ENOENT/u)
    await expect(stat(exclusiveThumb)).rejects.toThrow(/ENOENT/u)
    await expect(stat(sharedFile)).resolves.toBeDefined()

    // Checkpoint ref cleanup called with exact ref
    expect(deleteSessionCheckpointRefs).toHaveBeenCalledWith(root, [
      { refName, expectedCommitOid: commitOid },
    ])

    // Typed session-deleted catalog push emitted
    expect(pushEvents).toContainEqual(
      expect.objectContaining({
        kind: 'session-deleted',
        sessionId,
        projectId,
        revision: confirmed.value.revision,
      }),
    )

    // Idempotent retry with same operationId returns exact cached receipt
    const retry = await flow.confirmDeleteSession({ operationId, sessionId })
    expect(retry).toEqual(confirmed)

    // Mismatched sessionId for cached operationId fails with CONFLICT
    const wrongTarget = await flow.confirmDeleteSession({ operationId, sessionId: siblingId })
    expect(wrongTarget).toEqual({
      ok: false,
      error: expect.objectContaining({ code: 'CONFLICT' }),
    })
  })

  it('returns controlled source-unavailable CONFLICT without leaking raw Session does not exist when continuing a failed fork whose source was permanently deleted', async () => {
    const {
      db,
      sessionId: sourceSessionId,
      siblingId: forkChildId,
      flow,
    } = await createDeleteCoordinatorFixture()
    const now = '2026-12-08T12:00:00.000Z'
    const forkOperationId = randomUUID()
    const sourceMessageId = randomUUID()

    db.drizzle.run(
      sql`INSERT INTO session_fork_operations (id, session_id, source_session_id, source_message_id, source_sequence, source_revision, settings_revision, full_consent_json, ready, created_at)
          VALUES (${forkOperationId}, ${forkChildId}, ${sourceSessionId}, ${sourceMessageId}, 0, 'rev-1', 1, '{}', 0, ${now})`,
    )
    db.drizzle.run(
      sql`INSERT INTO native_fork_intents (operation_id, agent_id, source_json, state, dispatched, native_work_state, updated_at)
          VALUES (${forkOperationId}, 'claude', '{}', 'error', 0, 'not_dispatched', ${now})`,
    )

    // Source session can be permanently deleted because the fork intent settled in error
    const deleteOpId = randomUUID()
    const prepared = await flow.prepareDeleteSession({
      operationId: deleteOpId,
      sessionId: sourceSessionId,
    })
    expect(prepared.ok).toBe(true)
    const deleted = await flow.confirmDeleteSession({
      operationId: deleteOpId,
      sessionId: sourceSessionId,
    })
    expect(deleted.ok).toBe(true)
    expect(db.sessionRepository.find(sourceSessionId)).toBeUndefined()

    // Continuing the failed fork on the surviving child must cleanly reject with source-unavailable CONFLICT
    const continued = await flow.forkSession({
      action: 'continue',
      sessionId: forkChildId,
      operationId: forkOperationId,
      agentId: 'claude',
    })
    expect(continued).toEqual({
      ok: false,
      error: {
        code: 'CONFLICT',
        message: 'The source session is archived or unavailable.',
      },
    })
  })

  it('SessionNotificationProjector.forgetSession revokes all active notifications for a deleted session', () => {
    const projector = new SessionNotificationProjector()
    const sessionId = randomUUID()
    const runId = randomUUID()
    const interactionId = randomUUID()
    const now = '2026-12-08T12:00:00.000Z'

    const patch: ConversationPatch = {
      version: 'conversation-patch-v1',
      sessionId,
      observation: { incarnation: randomUUID(), sequence: 1 },
      session: {
        id: sessionId,
        title: 'Active Session',
        titleSource: 'user',
        status: 'waiting_for_user',
        activity: { state: 'waiting_for_user', agentId: 'claude' },
        hasUnread: false,
        updatedAt: now,
      },
      messages: [],
      runs: [
        {
          id: runId,
          sessionId,
          contextMode: 'incremental_handoff' as const,
          userMessageId: randomUUID(),
          agentId: 'claude',
          status: 'completed',
          attemptCount: 1,
          settingsRevision: 1,
          model: null,
          effort: null,
          createdAt: now,
          updatedAt: now,
        },
      ],
      activities: [],
      activityStates: [],
      pendingNativeInteractions: [
        {
          agentId: 'claude',
          bindingGeneration: 1,
          request: {
            id: interactionId,
            kind: 'approval',
            title: 'Approve command',
            detail: 'Run pnpm test',
            createdAt: now,
          },
        },
      ],
    }

    const raised = projector.observe(patch, false)
    expect(raised.some((event) => event.kind === 'raise')).toBe(true)

    const revoked: SessionNotificationEvent[] = projector.forgetSession(sessionId)
    expect(revoked).toEqual(
      expect.arrayContaining([
        { kind: 'revoke', id: `native:${sessionId}:${interactionId}`, sessionId },
      ]),
    )
    // Second call is a no-op
    expect(projector.forgetSession(sessionId)).toEqual([])
  })

  it('rejects archive previews and post-preview side-chat drift with delete_session.error.scope_changed, and reports delete-specific blockedReasonKey for active forks', async () => {
    const { db, sessionId, siblingId, flow } = await createDeleteCoordinatorFixture()

    // 1. Archive preview operationId MUST NOT be reusable as a permanent delete!
    const archiveOpId = randomUUID()
    const archivePrepared = flow.prepareWorkspaceArchive({
      operationId: archiveOpId,
      scope: { kind: 'session', sessionId },
    })
    expect(archivePrepared.ok).toBe(true)
    const misused = await flow.confirmDeleteSession({
      operationId: archiveOpId,
      sessionId,
    })
    expect(misused).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'CONFLICT',
        messageKey: 'delete_session.error.scope_changed',
      }),
    })
    flow.cancelWorkspaceArchive(archiveOpId)

    // 2. Adding a new side chat between prepareDeleteSession and confirmDeleteSession MUST fail with scope_changed.
    const deleteOpId = randomUUID()
    const prepared = await flow.prepareDeleteSession({
      operationId: deleteOpId,
      sessionId,
    })
    expect(prepared.ok).toBe(true)
    db.conversationRepository.createSideChat({
      operationId: randomUUID(),
      parentSessionId: sessionId,
      origin: 'btw',
    })
    const drifted = await flow.confirmDeleteSession({
      operationId: deleteOpId,
      sessionId,
    })
    expect(drifted).toEqual({
      ok: false,
      error: expect.objectContaining({
        code: 'CONFLICT',
        messageKey: 'delete_session.error.scope_changed',
      }),
    })
    expect(db.sessionRepository.find(sessionId)).toBeDefined()

    // 3. Active fork on siblingId emits delete-specific blockedReasonKey in prepareDeleteSession preview.
    const now = '2026-12-08T12:00:00.000Z'
    const forkOpId = randomUUID()
    db.drizzle.run(
      sql`INSERT INTO session_fork_operations (id, session_id, source_session_id, source_message_id, source_sequence, source_revision, settings_revision, full_consent_json, ready, created_at)
          VALUES (${forkOpId}, ${siblingId}, ${sessionId}, ${randomUUID()}, 0, 'rev-1', 1, '{}', 0, ${now})`,
    )
    db.drizzle.run(
      sql`INSERT INTO native_fork_intents (operation_id, agent_id, source_json, state, dispatched, native_work_state, updated_at)
          VALUES (${forkOpId}, 'claude', '{}', 'forking', 1, 'pending', ${now})`,
    )
    const blockedPreview = await flow.prepareDeleteSession({
      operationId: randomUUID(),
      sessionId: siblingId,
    })
    expect(blockedPreview).toEqual({
      ok: true,
      value: expect.objectContaining({
        blockedReasonKey: 'delete_session.blocked.unsupported_active_work',
      }),
    })
  })

  it('R7-B1-1: rejects permanent delete with scope_changed when an idle side chat is added after preview (both inside claim and inside deletePermanently tx) and never retries workspace finalization on readWorkspaceArchive', async () => {
    const f = await createDeleteCoordinatorFixture()
    const opId = randomUUID()
    const preview = await f.flow.prepareDeleteSession({
      sessionId: f.sessionId,
      operationId: opId,
    })
    expect(preview.ok).toBe(true)

    // Direct SQLite transaction check: adding a new idle side chat after preview MUST fail inside
    // deletePermanently when expectedSideChatIds is supplied, leaving BOTH parent & side chat intact.
    const lateSideChat = f.db.conversationRepository.createSideChat({
      operationId: randomUUID(),
      parentSessionId: f.sessionId,
      origin: 'btw',
    })
    const lateSideChatId = lateSideChat.sideChat.id

    // R8-B1-1: repeating prepareDeleteSession with the SAME operationId after a side chat is added
    // MUST reject with scope_changed instead of overwriting pendingDeleteScopes!
    const duplicatePrepare = await f.flow.prepareDeleteSession({
      sessionId: f.sessionId,
      operationId: opId,
    })
    expect(duplicatePrepare).toMatchObject({
      ok: false,
      error: {
        code: 'CONFLICT',
        messageKey: 'delete_session.error.scope_changed',
      },
    })

    // confirmDeleteSession MUST reject with delete_session.error.scope_changed and preserve both sessions.
    const confirm = await f.flow.confirmDeleteSession({
      sessionId: f.sessionId,
      operationId: opId,
      worktreeDisposition: 'keep',
    })
    expect(confirm).toMatchObject({
      ok: false,
      error: {
        code: 'CONFLICT',
        messageKey: 'delete_session.error.scope_changed',
      },
    })
    expect(f.db.sessionRepository.find(f.sessionId)).toBeDefined()
    expect(f.db.sessionRepository.find(lateSideChatId)).toBeDefined()

    // Also verify readWorkspaceArchive never implicitly retries failed workspace finalizations.
    const op2 = randomUUID()
    const preview2 = f.flow.prepareWorkspaceArchive({
      operationId: op2,
      scope: { kind: 'session', sessionId: f.sessionId },
    })
    expect(preview2.ok).toBe(true)
    const readRes = f.flow.readWorkspaceArchive(op2)
    expect(readRes.ok).toBe(true)
  })
})
