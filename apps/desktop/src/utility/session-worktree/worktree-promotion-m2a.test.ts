import { eq } from 'drizzle-orm'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type DefaultSessionSettings } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'
import {
  anchoredComments,
  collaborationTasks,
  nativeAgentContexts,
  sessionCheckpoints,
  sessions,
  workspaceChangeSets,
} from '@pact/persistence/schema'

import { GitLockPool } from '../workspace-changes/git-lock-pool'
import { WorkspaceChanges } from '../workspace-changes/workspace-changes'
import { SessionWorktreeError, SessionWorktreeManager } from './session-worktree-manager'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const createdAt = '2026-12-26T00:00:00.000Z'

const defaultSettings: DefaultSessionSettings = {
  lead: { agentId: 'codex', model: null, effort: null },
  roles: [defaultBuiltInAdvisorRole('claude')],
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Pact Test',
      GIT_AUTHOR_EMAIL: 'test@pact.local',
      GIT_COMMITTER_NAME: 'Pact Test',
      GIT_COMMITTER_EMAIL: 'test@pact.local',
    },
  }).trim()
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    // oxlint-disable-next-line no-await-in-loop -- Clean up fixtures sequentially.
    await fn()
  }
})

async function createPromotionFixture(options?: {
  onSwitched?: (sessionId: string, previousWorktreePath?: string) => void
  onEvictFamily?: (sessionIds: ReadonlySet<string>) => Promise<void> | void
}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'pact-wt-promote-m2a-')))
  const storageRoot = join(root, 'storage')
  const gitRepo = join(root, 'repo')
  const dbPath = join(root, 'pact.sqlite')
  mkdirSync(join(gitRepo, 'src'), { recursive: true })
  mkdirSync(storageRoot, { recursive: true })

  git(gitRepo, ['init', '-b', 'dev'])
  writeFileSync(join(gitRepo, 'src/app.ts'), 'export const version = 1\n', 'utf8')
  writeFileSync(join(gitRepo, 'README.md'), '# Pact Promotion Test\n', 'utf8')
  git(gitRepo, ['add', '-A'])
  git(gitRepo, ['commit', '-m', 'Initial commit'])

  const db = await PactDatabase.open({ filePath: dbPath, migrationsFolder })
  const projectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'repo',
    directoryPath: gitRepo,
    kind: 'git',
    createdAt,
  })

  const lockPool = new GitLockPool((message) => new SessionWorktreeError('WORKSPACE_BUSY', message))
  let managerRef: SessionWorktreeManager | undefined
  const workspaceChanges = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    storageRoot,
    dbPath,
    (session, project) => managerRef!.resolveSessionWorkspaceRoot(session, project),
    lockPool,
  )
  await workspaceChanges.initialize()

  const manager = new SessionWorktreeManager({
    projects: db.projectCatalogRepository,
    sessions: db.sessionRepository,
    worktrees: db.sessionWorktreeRepository,
    storageRoot,
    lockPool,
    workspaceChanges,
    onSessionWorkspaceSwitched: options?.onSwitched,
    onWorkspacePromoted: options?.onEvictFamily
      ? async (familyIds) => {
          await options.onEvictFamily?.(new Set(familyIds))
        }
      : undefined,
  })
  managerRef = manager
  await manager.initialize()

  cleanups.push(async () => {
    await manager.dispose()
    await workspaceChanges.dispose()
    db.close()
    await rm(root, { recursive: true, force: true })
  })

  return { root, storageRoot, gitRepo, db, projectId, manager, workspaceChanges }
}

describe('Module 2A: Post-Q&A Main -> Worktree promotion & workspace_generation fences', () => {
  it('promotes a settled non-empty Main session atomically, bumps family generation, fences historical Main Undo/Restore, and isolates worktree diffs', async () => {
    const evictedFamilies: Array<string[]> = []
    const f = await createPromotionFixture({
      onEvictFamily: (ids) => {
        evictedFamilies.push([...ids].toSorted())
      },
    })

    const rootSessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: rootSessionId, projectId: f.projectId, title: 'Main Q&A Session', createdAt },
      defaultSettings,
    )

    // 1. Complete a Q&A + edit turn on Main (workspaceGeneration = 0)
    const run1 = f.db.conversationRepository.beginRun({
      sessionId: rootSessionId,
      clientMessageId: randomUUID(),
      content: 'Edit src/app.ts on Main',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.workspaceChanges.start(run1, new AbortController().signal)).toBeUndefined()
    await writeFile(join(f.gitRepo, 'src/app.ts'), 'export const version = 2\n', 'utf8')
    f.db.conversationRepository.applyEvent(rootSessionId, run1.id, {
      agentId: 'codex',
      type: 'text.delta',
      turnId: 'main-t1',
      outputId: 'main-out-1',
      text: 'Updated src/app.ts on Main.',
    })
    f.db.conversationRepository.applyEvent(rootSessionId, run1.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'main-t1',
      outcome: 'completed',
    })
    const mainSummary = await f.workspaceChanges.finish(run1.id)
    expect(mainSummary?.state).toBe('ready')
    expect(mainSummary?.workspaceGeneration).toBe(0)
    expect(mainSummary?.postCheckpointId).toBeTruthy()
    const mainPostCheckpointId = mainSummary!.postCheckpointId!

    // Also create a Main protective_restore checkpoint so we verify cross-gen filtering in listCheckpoints
    const mainProtectiveId = randomUUID()
    f.db.drizzle
      .insert(sessionCheckpoints)
      .values({
        id: mainProtectiveId,
        sessionId: rootSessionId,
        projectId: f.projectId,
        runId: null,
        sequence: 50,
        kind: 'protective_restore',
        refName: `refs/pact/checkpoints/${rootSessionId}/50`,
        commitOid: 'f'.repeat(40),
        treeOid: 'e'.repeat(40),
        headCommitOid: 'd'.repeat(40),
        pinned: false,
        workspaceGeneration: 0,
        createdAt,
      })
      .run()

    // 2. Create a settled child Side Chat + seed native_agent_contexts for BOTH root and Side Chat
    const sideChatId = randomUUID()
    f.db.drizzle
      .insert(sessions)
      .values({
        id: sideChatId,
        projectId: f.projectId,
        title: 'Side Chat',
        titleSource: 'user',
        status: 'idle',
        settingsRevision: 1,
        parentSessionId: rootSessionId,
        sideChatOrigin: 'btw',
        anchorCutoffId: run1.userMessageId,
        workspaceGeneration: 0,
        createdAt,
        updatedAt: createdAt,
      })
      .run()
    for (const sid of [rootSessionId, sideChatId]) {
      f.db.drizzle
        .insert(nativeAgentContexts)
        .values({
          sessionId: sid,
          agentId: 'codex',
          roleId: 'lead',
          nativeSessionId: `native-thread-${sid}`,
          state: 'active',
          bindingGeneration: 1,
          updatedAt: createdAt,
        })
        .run()
    }

    // 3. Overview reports 'promote_from_main' on settled non-empty Main
    const preOverview = await f.manager.listProjectWorktrees(f.projectId, rootSessionId)
    expect(preOverview.ok).toBe(true)
    if (!preOverview.ok) return
    expect(preOverview.value.workspaceTransitionAvailability).toBe('promote_from_main')

    // 4. Promote Main -> New Worktree
    const promoted = await f.manager.bindSessionWorktree({
      sessionId: rootSessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/post-qa-promote' },
    })
    expect(promoted.ok).toBe(true)
    if (!promoted.ok) return
    const wt = promoted.value.change.session.worktree!
    expect(wt.branchName).toBe('feat/post-qa-promote')
    expect(promoted.value.change.session.workspaceGeneration).toBe(1)
    expect(promoted.value.promotionAction).toMatchObject({
      kind: 'enter_worktree',
      sourceSessionId: rootSessionId,
      sourceRunId: run1.id,
      status: 'completed',
      summary: {
        worktreeId: wt.id,
        worktreeAttached: true,
        worktreeBranch: 'feat/post-qa-promote',
        worktreeBaseRef: 'dev',
        promotionSource: 'user',
      },
    })

    // 5. Verify whole-family generation bump, native context reset, eviction, and baseline checkpoint
    const rootRow = f.db.drizzle
      .select({ gen: sessions.workspaceGeneration, wtId: sessions.worktreeId })
      .from(sessions)
      .where(eq(sessions.id, rootSessionId))
      .get()
    const sideRow = f.db.drizzle
      .select({ gen: sessions.workspaceGeneration })
      .from(sessions)
      .where(eq(sessions.id, sideChatId))
      .get()
    expect(rootRow).toEqual({ gen: 1, wtId: wt.id })
    expect(sideRow).toEqual({ gen: 1 })

    const nativeRows = f.db.drizzle.select().from(nativeAgentContexts).all()
    for (const ctx of nativeRows) {
      expect(ctx.nativeSessionId).toBeNull()
      expect(ctx.state).toBe('superseded')
      expect(ctx.bindingGeneration).toBeGreaterThanOrEqual(2)
    }
    expect(evictedFamilies).toContainEqual([rootSessionId, sideChatId].toSorted())

    const gen1Checkpoints = f.db.drizzle
      .select()
      .from(sessionCheckpoints)
      .where(eq(sessionCheckpoints.sessionId, rootSessionId))
      .all()
      .filter((cp) => cp.workspaceGeneration === 1)
    expect(gen1Checkpoints.some((cp) => cp.kind === 'task_baseline')).toBe(true)

    // listCheckpoints only exposes current generation (gen 1), never gen-0 protective_restore checkpoints
    const listedCps = f.workspaceChanges.listCheckpoints({ sessionId: rootSessionId }).checkpoints
    expect(listedCps.every((cp) => (cp.workspaceGeneration ?? 0) === 1)).toBe(true)
    expect(listedCps.map((cp) => cp.id)).not.toContain(mainProtectiveId)
    expect(promoted.value.promotionAction?.sourceMessageId).not.toBe(run1.userMessageId)
    expect(promoted.value.promotionAction?.sourceMessageId).toBeTruthy()

    // 6. Historical Main changes remain readable, projected read-only, and strictly fenced against Undo & Restore
    const historicalPage = await f.workspaceChanges.readPageAsync({ changeSetId: run1.id })
    expect(historicalPage.changeSet.undoableFileCount).toBe(0)
    expect(historicalPage.changeSet.undoUnavailableReason).toBeTruthy()
    expect(historicalPage.files.map((item) => item.path)).toEqual(['src/app.ts'])

    await expect(f.workspaceChanges.undo(run1.id)).rejects.toThrow(/earlier workspace|workspace/i)
    await expect(f.workspaceChanges.undo(run1.id, undefined, 'src/app.ts')).rejects.toThrow(
      /earlier workspace|workspace/i,
    )
    await expect(
      f.workspaceChanges.restoreCheckpoint({
        sessionId: rootSessionId,
        checkpointId: mainPostCheckpointId,
      }),
    ).rejects.toThrow(/earlier workspace|workspace/i)
    // Main and Worktree files remain completely untouched after rejected historical operations
    expect(await readFile(join(f.gitRepo, 'src/app.ts'), 'utf8')).toBe('export const version = 2\n')
    expect(await readFile(join(wt.canonicalPath, 'src/app.ts'), 'utf8')).toBe(
      'export const version = 1\n',
    )

    // 7. New run inside the promoted worktree records workspaceGeneration = 1 & isolated diffs/Undo
    const commentsRev =
      f.db.drizzle
        .select({ rev: sessions.commentsRevision })
        .from(sessions)
        .where(eq(sessions.id, rootSessionId))
        .get()?.rev ?? 0
    const run2 = f.db.conversationRepository.beginRun({
      sessionId: rootSessionId,
      clientMessageId: randomUUID(),
      content: 'Edit README inside worktree',
      expectedCommentsRevision: commentsRev,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    expect(await f.workspaceChanges.start(run2, new AbortController().signal)).toBeUndefined()
    await writeFile(join(wt.canonicalPath, 'README.md'), '# Edited in Worktree\n', 'utf8')
    f.db.conversationRepository.applyEvent(rootSessionId, run2.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'wt-t2',
      outcome: 'completed',
    })
    const wtSummary = await f.workspaceChanges.finish(run2.id)
    expect(wtSummary?.state).toBe('ready')
    expect(wtSummary?.workspaceGeneration).toBe(1)

    const sessionDiff = await f.workspaceChanges.readSessionDiff({
      sessionId: rootSessionId,
      target: 'latest_checkpoint',
    })
    expect(sessionDiff.files.map((file) => file.path)).toEqual(['README.md'])

    const undoneWt = await f.workspaceChanges.undo(run2.id)
    expect(undoneWt.state).toBe('undone')
    expect(await readFile(join(wt.canonicalPath, 'README.md'), 'utf8')).toBe(
      '# Pact Promotion Test\n',
    )
    expect(await readFile(join(f.gitRepo, 'src/app.ts'), 'utf8')).toBe('export const version = 2\n')

    // 8. Promoted worktree session can now exit back to Main ('exit_to_main'), but bare main switch without explicit exitAction is rejected
    const postOverview = await f.manager.listProjectWorktrees(f.projectId, rootSessionId)
    expect(postOverview.ok).toBe(true)
    if (!postOverview.ok) return
    expect(postOverview.value.workspaceTransitionAvailability).toBe('exit_to_main')

    const secondSwitch = await f.manager.bindSessionWorktree({
      sessionId: rootSessionId,
      target: { mode: 'main' },
    })
    expect(secondSwitch.ok).toBe(false)
  })

  it('reuses a preserved worktree with sourceRunId:null, enforces active /plan and side-chat blocks, and keeps post-commit notification errors non-destructive', async () => {
    let throwOnSwitch = false
    const f = await createPromotionFixture({
      onSwitched: () => {
        if (throwOnSwitch) throw new Error('cosmetic post-commit notification failure')
      },
    })

    // 1. Prepare a preserved worktree via an archived session
    const donorSessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: donorSessionId, projectId: f.projectId, title: 'Donor', createdAt },
      defaultSettings,
    )
    const donorBound = await f.manager.bindSessionWorktree({
      sessionId: donorSessionId,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/reusable-wt' },
    })
    expect(donorBound.ok).toBe(true)
    if (!donorBound.ok) return
    const preservedWtId = donorBound.value.change.session.worktree!.id
    f.db.sessionRepository.archive(donorSessionId, undefined, { removeWorktree: false })

    // 2. Create a non-empty Main session with ONLY an anchored comment (0 runs)
    const mainSessionId = randomUUID()
    f.db.sessionRepository.create(
      { id: mainSessionId, projectId: f.projectId, title: 'Commented Main', createdAt },
      defaultSettings,
    )
    f.db.drizzle
      .insert(anchoredComments)
      .values({
        id: randomUUID(),
        sessionId: mainSessionId,
        position: 0,
        body: 'Needs isolated branch',
        anchorJson: JSON.stringify({ type: 'file', path: 'src/app.ts' }),
        createdAt,
        updatedAt: createdAt,
      })
      .run()

    // 3. Active unfinished /plan CollaborationTask blocks promotion
    const taskId = randomUUID()
    f.db.drizzle
      .insert(collaborationTasks)
      .values({
        id: taskId,
        sessionId: mainSessionId,
        stateJson: JSON.stringify({
          protocol: 'native-workflow-v1',
          kind: 'plan',
          stage: 'plan',
          status: 'ready',
        }),
        active: true,
        updatedAt: createdAt,
      })
      .run()
    const blockedPlanOverview = await f.manager.listProjectWorktrees(f.projectId, mainSessionId)
    expect(blockedPlanOverview).toMatchObject({
      ok: true,
      value: { workspaceTransitionAvailability: 'blocked_collaboration_task' },
    })
    const blockedByPlan = await f.manager.bindSessionWorktree({
      sessionId: mainSessionId,
      target: { mode: 'reuse', worktreeId: preservedWtId },
    })
    expect(blockedByPlan.ok).toBe(false)

    // Complete the plan task -> now promotion into preserved worktree succeeds even when onSwitched throws!
    f.db.drizzle
      .update(collaborationTasks)
      .set({
        active: false,
        stateJson: JSON.stringify({
          protocol: 'native-workflow-v1',
          kind: 'plan',
          stage: 'plan',
          status: 'complete',
        }),
        updatedAt: createdAt,
      })
      .where(eq(collaborationTasks.id, taskId))
      .run()

    throwOnSwitch = true
    const reused = await f.manager.bindSessionWorktree({
      sessionId: mainSessionId,
      target: { mode: 'reuse', worktreeId: preservedWtId },
    })
    expect(reused.ok).toBe(true)
    if (!reused.ok) return
    expect(reused.value.change.session.worktree?.id).toBe(preservedWtId)
    expect(reused.value.promotionAction).toMatchObject({
      kind: 'enter_worktree',
      sourceRunId: null,
      summary: {
        worktreeId: preservedWtId,
        worktreeBranch: 'feat/reusable-wt',
        promotionSource: 'user',
      },
    })
    expect(f.db.sessionWorktreeRepository.findById(preservedWtId)?.status).toBe('active')

    // 4. Side Chat direct promotion is rejected
    const sideChat = f.db.conversationRepository.createSideChat({
      operationId: randomUUID(),
      parentSessionId: mainSessionId,
      origin: 'btw',
    }).sideChat
    const sideOverview = await f.manager.listProjectWorktrees(f.projectId, sideChat.id)
    expect(sideOverview).toMatchObject({
      ok: true,
      value: { workspaceTransitionAvailability: 'blocked_side_chat' },
    })
    const sideAttempt = await f.manager.bindSessionWorktree({
      sessionId: sideChat.id,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/side-blocked' },
    })
    expect(sideAttempt.ok).toBe(false)
  })

  it('protects active workspaceGeneration task_baseline in findPrunableCheckpoints and rolls back new checkout if baseline capture fails', async () => {
    const f = await createPromotionFixture()
    const sid = randomUUID()
    f.db.sessionRepository.create(
      { id: sid, projectId: f.projectId, title: 'Prune & Rollback', createdAt },
      defaultSettings,
    )
    const run1 = f.db.conversationRepository.beginRun({
      sessionId: sid,
      clientMessageId: randomUUID(),
      content: 'First edit on Main',
      expectedCommentsRevision: 0,
      commentIds: [],
      agentId: 'codex',
      settingsRevision: 1,
      model: null,
      effort: null,
    }).run
    await f.workspaceChanges.start(run1, new AbortController().signal)
    await writeFile(join(f.gitRepo, 'src/app.ts'), 'export const version = 9\n', 'utf8')
    f.db.conversationRepository.applyEvent(sid, run1.id, {
      agentId: 'codex',
      type: 'turn.completed',
      turnId: 'prune-t1',
      outcome: 'completed',
    })
    await f.workspaceChanges.finish(run1.id)

    // 1. Fail baseline capture during promotion -> new worktree checkout & branch must roll back cleanly
    const captureSpy = vi
      .spyOn(f.workspaceChanges, 'withPromotionBaseline')
      .mockRejectedValueOnce(new Error('simulated baseline capture failure'))
    const failedPromote = await f.manager.bindSessionWorktree({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/baseline-fail-rollback' },
    })
    captureSpy.mockRestore()
    expect(failedPromote.ok).toBe(false)
    expect(git(f.gitRepo, ['branch', '--list', 'feat/baseline-fail-rollback'])).toBe('')
    expect(f.db.sessionRepository.find(sid)?.worktree).toBeUndefined()
    expect(f.db.sessionRepository.find(sid)?.workspaceGeneration).toBe(0)

    // 2. Now promote cleanly and verify findPrunableCheckpoints protects the active gen-1 task_baseline
    // Note: run1 had no visible assistant message (failed/stopped-like), so enter_worktree anchors cleanly
    // to the latest visible message (run1.userMessageId) with sourceRunId: null!
    const okPromote = await f.manager.bindSessionWorktree({
      sessionId: sid,
      target: { mode: 'new', baseRef: 'dev', branchName: 'feat/prune-safe' },
    })
    expect(okPromote.ok).toBe(true)
    if (!okPromote.ok) return
    expect(okPromote.value.promotionAction).toMatchObject({
      kind: 'enter_worktree',
      sourceRunId: null,
      sourceMessageId: run1.userMessageId,
    })
    const windowAfterPromote = f.db.conversationRepository.readPage({
      sessionId: sid,
      scope: 'messages',
    })
    expect(windowAfterPromote.scope).toBe('messages')
    if (windowAfterPromote.scope !== 'messages') return
    expect(
      windowAfterPromote.sessionControlActions?.some(
        (action) =>
          action.kind === 'enter_worktree' && action.sourceMessageId === run1.userMessageId,
      ),
    ).toBe(true)

    const activeBaseline = f.db.drizzle
      .select()
      .from(sessionCheckpoints)
      .where(eq(sessionCheckpoints.sessionId, sid))
      .all()
      .find((cp) => cp.workspaceGeneration === 1 && cp.kind === 'task_baseline')
    expect(activeBaseline).toBeDefined()

    // Insert several newer turn_settled checkpoints in gen 1 so retention limit (1) triggers pruning
    for (let i = 0; i < 4; i += 1) {
      f.db.drizzle
        .insert(sessionCheckpoints)
        .values({
          id: randomUUID(),
          sessionId: sid,
          projectId: f.projectId,
          runId: null,
          sequence: 100 + i,
          kind: 'turn_settled',
          refName: `refs/pact/checkpoints/${sid}/${100 + i}`,
          commitOid: `${i}`.repeat(40),
          treeOid: `${i}`.repeat(40),
          headCommitOid: 'a'.repeat(40),
          pinned: false,
          workspaceGeneration: 1,
          createdAt: `2026-12-26T00:0${i + 1}:00.000Z`,
        })
        .run()
    }
    const prunable = f.db.workspaceChangesRepository.findPrunableCheckpoints(sid, 1)
    expect(prunable.map((cp) => cp.id)).not.toContain(activeBaseline!.id)

    // Confirm historical gen-0 changeSet stays in SQLite untouched
    const cs0 = f.db.drizzle
      .select()
      .from(workspaceChangeSets)
      .where(eq(workspaceChangeSets.id, run1.id))
      .get()
    expect(cs0?.workspaceGeneration).toBe(0)
  })
})
