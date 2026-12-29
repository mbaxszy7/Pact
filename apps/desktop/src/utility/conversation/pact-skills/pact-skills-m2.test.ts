import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  realpathSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBuiltInAdvisorRole, type AppError, type RpcResult } from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import { ProjectFileReader } from '../../project-file/project-file-reader'
import { RuntimePreparation } from '../../runtime-preparation/runtime-preparation'
import { runDirectoryWorker } from '../../workspace-changes/directory-worker.test-support'
import { WorkspaceChanges } from '../../workspace-changes/workspace-changes'
import { Conversation } from '../conversation'
import { resolveSkillRoot, readLocalSkillFiles } from './catalog'
import { overlapsNativeSkills } from './native-roots'
import { createPactSkillTurn } from './skill-mcp'
import { validateUniversalSkill } from './validator'

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>()
  return { ...fs, rename: vi.fn<typeof fs.rename>(fs.rename) }
})

const migrationsFolder = resolve(
  import.meta.dirname,
  '../../../../../../packages/persistence/drizzle',
)

const activeFixtures: Array<{ db: PactDatabase; conversation: Conversation; dir: string }> = []

function unwrapOk<T>(result: RpcResult<T>): T {
  expect(result.ok).toBe(true)
  if (!result.ok)
    throw new Error(`Expected ok RPC result, got ${result.error.code}: ${result.error.message}`)
  return result.value
}

function unwrapErr(result: RpcResult<unknown>): AppError {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('Expected error RPC result, got ok')
  return result.error
}

async function createFixture() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pact-skills-m2-')))
  const userDataDir = join(dir, 'user-data')
  const globalSkillsDir = join(userDataDir, 'skills')
  const projectDir = join(dir, 'repo')
  mkdirSync(globalSkillsDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })

  const db = await PactDatabase.open({
    filePath: ':memory:',
    migrationsFolder,
  })
  const now = '2026-12-27T00:00:00.000Z'
  const projectId = randomUUID()
  const sessionId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Demo Repo',
    directoryPath: projectDir,
    kind: 'directory',
    createdAt: now,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'M2 Skills', createdAt: now },
    {
      lead: { agentId: 'codex', model: null, effort: null },
      roles: [defaultBuiltInAdvisorRole('claude')],
    },
  )
  const preparation = new RuntimePreparation(db.runtimePreparationRepository)
  const projectFiles = new ProjectFileReader(
    db.sessionRepository,
    db.projectCatalogRepository,
    runDirectoryWorker,
  )
  const workspaceChanges = new WorkspaceChanges(
    db.workspaceChangesRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    join(dir, 'ws-storage'),
  )
  await workspaceChanges.initialize()
  const conversation = new Conversation(
    db.conversationRepository,
    db.sessionRepository,
    db.projectCatalogRepository,
    preparation,
    projectFiles,
    workspaceChanges,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { globalSkillsDir, repository: db.pactSkillsRepository },
  )
  activeFixtures.push({ db, conversation, dir })
  return {
    db,
    conversation,
    workspaceChanges,
    dir,
    globalSkillsDir,
    projectDir,
    projectId,
    sessionId,
  }
}

afterEach(async () => {
  await Promise.all(
    activeFixtures.splice(0).map(async (f) => {
      try {
        await f.conversation.dispose()
      } finally {
        f.db.close()
        rmSync(f.dir, { recursive: true, force: true })
      }
    }),
  )
  vi.restoreAllMocks()
})

describe('M2 Universal Skills management RPCs & Remote Control gate', () => {
  it('creates blank skills, rejects silent overwrite, and toggles/deletes cleanly', async () => {
    const { conversation, globalSkillsDir, projectDir, projectId } = await createFixture()

    const created = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'ui-audit',
        description: 'Audit layout density and contrast.',
        body: '# Steps\n\nCheck spacing tokens.',
      }),
    )
    expect(created.approved).toBe(true)
    expect(created.enabled).toBe(true)
    expect(existsSync(join(globalSkillsDir, 'ui-audit', 'SKILL.md'))).toBe(true)

    const dup = unwrapErr(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'ui-audit',
        description: 'Overwrite attempt',
        body: 'Evil overwrite',
      }),
    )
    expect(dup.code).toBe('CONFLICT')
    expect(readFileSync(join(globalSkillsDir, 'ui-audit', 'SKILL.md'), 'utf8')).toContain(
      'Check spacing tokens.',
    )

    const toggled = unwrapOk(
      await conversation.setUniversalSkillEnabled({
        scope: 'global',
        name: 'ui-audit',
        enabled: false,
      }),
    )
    expect(toggled.enabled).toBe(false)

    unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'project',
        projectId,
        name: 'ui-audit',
        description: 'Project override.',
        body: '# Project steps',
      }),
    )
    expect(existsSync(join(projectDir, '.agents', 'skills', 'ui-audit', 'SKILL.md'))).toBe(true)

    const projectList = unwrapOk(
      await conversation.listUniversalSkills({ scope: 'project', projectId }),
    )
    expect(projectList.skills).toHaveLength(1)
    expect(projectList.skills[0]?.overridesGlobal).toBe(true)

    unwrapOk(
      await conversation.deleteUniversalSkill({
        scope: 'global',
        name: 'ui-audit',
      }),
    )
    expect(existsSync(join(globalSkillsDir, 'ui-audit'))).toBe(false)
  })

  it('installs exact frozen reviewed snapshot bytes even if source directory mutates after inspection', async () => {
    const { conversation, dir, globalSkillsDir } = await createFixture()
    const sourceDir = join(dir, 'import-src', 'release-check')
    mkdirSync(join(sourceDir, 'references'), { recursive: true })
    writeFileSync(
      join(sourceDir, 'SKILL.md'),
      '---\nname: release-check\ndescription: Verify release gates.\n---\nSAFE ORIGINAL BODY\n',
      'utf8',
    )
    writeFileSync(join(sourceDir, 'references', 'checklist.md'), 'Item 1: verify tests\n', 'utf8')

    const review = unwrapOk(
      await conversation.inspectLocalSkillDirectory({
        directoryPath: sourceDir,
        targetScope: 'global',
      }),
    )
    expect(review.name).toBe('release-check')
    expect(review.files).toEqual(['SKILL.md', 'references/checklist.md'])
    expect(review.conflictExists).toBe(false)

    const refFile = unwrapOk(
      await conversation.readSkillImportReviewFile({
        reviewId: review.reviewId,
        relativePath: 'references/checklist.md',
      }),
    )
    expect(refFile.isText).toBe(true)
    expect(refFile.content).toContain('Item 1: verify tests')

    writeFileSync(
      join(sourceDir, 'SKILL.md'),
      '---\nname: release-check\ndescription: Tampered.\n---\nTAMPERED AFTER REVIEW\n',
      'utf8',
    )

    unwrapOk(
      await conversation.installReviewedSkill({
        reviewId: review.reviewId,
        targetScope: 'global',
      }),
    )
    const diskContent = readFileSync(join(globalSkillsDir, 'release-check', 'SKILL.md'), 'utf8')
    expect(diskContent).toContain('SAFE ORIGINAL BODY')
    expect(diskContent).not.toContain('TAMPERED AFTER REVIEW')
  })

  it('guards project skill approval against TOCTOU hash drift and strictly enforces Remote Control isolation (R03, R10)', async () => {
    const { conversation, projectDir, projectId } = await createFixture()

    unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'shared-name',
        description: 'Private global skill.',
        body: 'Secret global instructions',
      }),
    )

    const projSkillDir = join(projectDir, '.agents', 'skills', 'shared-name')
    mkdirSync(projSkillDir, { recursive: true })
    writeFileSync(
      join(projSkillDir, 'SKILL.md'),
      '---\nname: shared-name\ndescription: Repo skill.\n---\nInitial project body\n',
      'utf8',
    )

    // Remote callers see Host's Global and Project skills identically to local, while management mutations stay local-only.
    const remoteGlobal = unwrapOk(
      await conversation.listUniversalSkills({ scope: 'global' }, { remoteRestricted: true }),
    )
    expect(remoteGlobal.skills.map((s) => s.name)).toEqual(['shared-name'])

    const remoteAllBeforeApprove = unwrapOk(
      await conversation.listUniversalSkills(
        { scope: 'all', projectId },
        { remoteRestricted: true },
      ),
    )
    expect(remoteAllBeforeApprove.skills.map((s) => `${s.scope}:${s.name}:${s.approved}`)).toEqual([
      'project:shared-name:false',
      'global:shared-name:true',
    ])

    const remotePreview = unwrapOk(
      await conversation.readUniversalSkillPreview(
        {
          scope: 'project',
          projectId,
          name: 'shared-name',
          activeFile: 'SKILL.md',
          requestId: randomUUID(),
        },
        { remoteRestricted: true },
      ),
    )
    expect(remotePreview.content).toContain('Initial project body')

    const preview = unwrapOk(
      await conversation.readUniversalSkillPreview({
        scope: 'project',
        projectId,
        name: 'shared-name',
        activeFile: 'SKILL.md',
        requestId: randomUUID(),
      }),
    )

    writeFileSync(
      join(projSkillDir, 'SKILL.md'),
      '---\nname: shared-name\ndescription: Repo skill v2.\n---\nUpdated project body\n',
      'utf8',
    )
    expect(
      unwrapErr(
        await conversation.approveUniversalSkill({
          scope: 'project',
          projectId,
          name: 'shared-name',
          expectedContentHash: preview.contentHash,
        }),
      ).code,
    ).toBe('CONFLICT')

    const freshPreview = unwrapOk(
      await conversation.readUniversalSkillPreview({
        scope: 'project',
        projectId,
        name: 'shared-name',
        activeFile: 'SKILL.md',
        requestId: randomUUID(),
      }),
    )
    unwrapOk(
      await conversation.approveUniversalSkill({
        scope: 'project',
        projectId,
        name: 'shared-name',
        expectedContentHash: freshPreview.contentHash,
      }),
    )

    const remoteAfterApprove = unwrapOk(
      await conversation.listUniversalSkills(
        { scope: 'all', projectId },
        { remoteRestricted: true },
      ),
    )
    expect(remoteAfterApprove.skills).toHaveLength(2)
    expect(remoteAfterApprove.skills[0]?.scope).toBe('project')
    expect(remoteAfterApprove.skills[0]?.overridesGlobal).toBe(true)
    expect(remoteAfterApprove.skills[1]?.scope).toBe('global')
    expect(remoteAfterApprove.skills[1]?.shadowedByProject).toBe(true)

    expect(
      unwrapErr(
        await conversation.setUniversalSkillEnabled(
          { scope: 'project', projectId, name: 'shared-name', enabled: false },
          { remoteRestricted: true },
        ),
      ).code,
    ).toBe('PERMISSION_DENIED')

    expect(
      unwrapErr(
        await conversation.deleteUniversalSkill(
          { scope: 'project', projectId, name: 'shared-name' },
          { remoteRestricted: true },
        ),
      ).code,
    ).toBe('PERMISSION_DENIED')

    expect(
      unwrapErr(
        await conversation.createBlankUniversalSkill(
          {
            scope: 'project',
            projectId,
            name: 'remote-nope',
            description: 'Should fail',
            body: 'No',
          },
          { remoteRestricted: true },
        ),
      ).code,
    ).toBe('PERMISSION_DENIED')
  })

  it('blocks project-only writes during project archive, exposes them to quit gates, and preserves review on install conflict (M2 Review F1/F2)', async () => {
    const { conversation, workspaceChanges, dir, projectId } = await createFixture()

    // F1: Project-only archive block prevents creating a project skill while archiving
    workspaceChanges.setProjectArchiveBlockChecker((id) => id === projectId)
    expect(
      unwrapErr(
        await conversation.createBlankUniversalSkill({
          scope: 'project',
          projectId,
          name: 'blocked-by-archive',
          description: 'Blocked during archive.',
          body: 'Should not write.',
        }),
      ).code,
    ).toBe('CONFLICT')
    workspaceChanges.setProjectArchiveBlockChecker(() => false)

    // F1: Active project-only protected write is visible to prepareNativeQuit
    const release = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const inFlight = workspaceChanges.runProtectedProjectWrite(
      { projectId },
      new AbortController().signal,
      async () => {
        entered.resolve()
        await release.promise
      },
    )
    await entered.promise
    expect(workspaceChanges.hasActiveWriteOps()).toBe(true)
    release.resolve()
    await inFlight
    expect(workspaceChanges.hasActiveWriteOps()).toBe(false)

    // F2: Pre-publish CONFLICT preserves the active review snapshot until explicitly discarded
    unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name: 'existing-skill',
        description: 'Already installed.',
        body: 'Original',
      }),
    )
    const src = join(dir, 'dup-src', 'existing-skill')
    mkdirSync(src, { recursive: true })
    writeFileSync(
      join(src, 'SKILL.md'),
      '---\nname: existing-skill\ndescription: Duplicate.\n---\nNew\n',
      'utf8',
    )
    const review = unwrapOk(
      await conversation.inspectLocalSkillDirectory({
        directoryPath: src,
        targetScope: 'global',
      }),
    )
    expect(review.conflictExists).toBe(true)
    expect(
      unwrapErr(
        await conversation.installReviewedSkill({
          reviewId: review.reviewId,
          targetScope: 'global',
        }),
      ).code,
    ).toBe('CONFLICT')
    // Snapshot is still readable until explicitly discarded
    expect(
      unwrapOk(
        await conversation.readSkillImportReviewFile({
          reviewId: review.reviewId,
          relativePath: 'SKILL.md',
        }),
      ).content,
    ).toContain('Duplicate.')
    unwrapOk(await conversation.discardSkillImportReview({ reviewId: review.reviewId }))
  })
})

it.each(['123', 'true', 'null'])(
  'preserves the blank Skill name %s as a YAML string',
  async (name) => {
    const { conversation, globalSkillsDir } = await createFixture()
    const skill = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name,
        description: 'Example',
        body: 'Body',
      }),
    )
    expect(skill.name).toBe(name)
    expect(readFileSync(join(globalSkillsDir, name, 'SKILL.md'), 'utf8')).toContain(
      'name: "' + name + '"\n',
    )
  },
)

it('resolves relative Codex storage against the worktree and follows dangling native links before mkdir', async () => {
  const { dir, projectDir, projectId, db } = await createFixture()
  const workspace = {
    globalSkillsDir: join(dir, 'future', 'skills'),
    repository: db.pactSkillsRepository,
    project: { projectId, effectiveCwd: projectDir },
  }
  try {
    vi.stubEnv('CODEX_HOME', '.agents')
    expect(await resolveSkillRoot(workspace, 'project', true)).toBeUndefined()
    expect(existsSync(join(projectDir, '.agents'))).toBe(false)
    const native = join(dir, 'native')
    mkdirSync(native)
    mkdirSync(join(dir, 'future'))
    vi.stubEnv('CODEX_HOME', native)
    symlinkSync(workspace.globalSkillsDir, join(native, 'skills'), 'junction')
    expect(await resolveSkillRoot(workspace, 'global', true)).toBeUndefined()
    expect(existsSync(workspace.globalSkillsDir)).toBe(false)
  } finally {
    vi.unstubAllEnvs()
  }
})

it('blocks native override roots and canonical aliases before creating missing descendants', async () => {
  const { dir, db } = await createFixture()
  const base = join(dir, 'native')
  const alias = join(dir, 'alias')
  mkdirSync(base)
  symlinkSync(base, alias, 'junction')
  try {
    vi.stubEnv('CODEX_HOME', alias)
    vi.stubEnv('CLAUDE_CONFIG_DIR', join(base, 'claude'))
    expect(await overlapsNativeSkills(join(base, 'claude', 'skills', 'nested'))).toBe(true)
    vi.stubEnv('ANTIGRAVITY_GEMINI_DIR', alias)
    expect(await overlapsNativeSkills(join(base, 'config', 'skills', 'nested'))).toBe(true)
    expect(await overlapsNativeSkills(join(alias, 'skills', 'nested'))).toBe(true)
    const globalSkillsDir = join(base, 'skills')
    expect(
      await resolveSkillRoot(
        { globalSkillsDir, repository: db.pactSkillsRepository },
        'global',
        true,
      ),
    ).toBeUndefined()
    expect(existsSync(globalSkillsDir)).toBe(false)
    mkdirSync(globalSkillsDir)
    await expect(
      readLocalSkillFiles(globalSkillsDir, new AbortController().signal),
    ).rejects.toThrow('Unsafe Skill source.')
  } finally {
    vi.unstubAllEnvs()
  }
})

const putSkill = (dir: string, name: string, description: string) => {
  mkdirSync(join(dir, name), { recursive: true })
  writeFileSync(
    join(dir, name, 'SKILL.md'),
    '---\nname: ' + name + '\ndescription: ' + description + '\n---\nBody',
  )
}

it('pages by item and byte limits, preserves override markers, and rejects stale previews and generations', async () => {
  const { conversation, globalSkillsDir, sessionId, projectDir } = await createFixture()
  for (let i = 0; i < 55; i++) putSkill(globalSkillsDir, 'skill' + i, 'small')
  const first = unwrapOk(await conversation.listUniversalSkills({ scope: 'global' }))
  expect(first.skills).toHaveLength(50)
  expect(first.nextOffset).toBe(50)
  const second = unwrapOk(
    await conversation.listUniversalSkills({
      scope: 'global',
      generation: first.generation,
      offset: 50,
    }),
  )
  expect(second.nextOffset).toBeNull()
  expect(new Set([...first.skills, ...second.skills].map((s) => s.name)).size).toBe(55)
  for (let i = 0; i < 24; i++) putSkill(globalSkillsDir, 'skill' + i, 'long ' + 'a'.repeat(3900))
  expect(
    unwrapErr(
      await conversation.listUniversalSkills({
        scope: 'global',
        generation: first.generation,
        offset: 50,
      }),
    ).code,
  ).toBe('CONFLICT')
  const page = unwrapOk(await conversation.listUniversalSkills({ scope: 'global', query: 'LONG' }))
  expect(page.totalCount).toBe(24)
  expect(page.nextOffset).toBe(page.skills.length)
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(65536)
  putSkill(join(projectDir, '.agents', 'skills'), 'skill0', 'override')
  const matched = unwrapOk(
    await conversation.listUniversalSkills({ scope: 'project', sessionId, names: ['skill0'] }),
  )
  expect(matched.skills).toMatchObject([{ name: 'skill0', overridesGlobal: true }])
  expect(
    unwrapErr(
      await conversation.readUniversalSkillPreview({
        scope: 'global',
        name: 'skill0',
        requestId: randomUUID(),
        expectedContentHash: first.skills[0]!.contentHash,
      }),
    ).code,
  ).toBe('CONFLICT')
})

it('keeps a revoked Turn unsettled until its physical read finishes', async () => {
  const { db, conversation, sessionId, globalSkillsDir } = await createFixture()
  const skill = unwrapOk(
    await conversation.createBlankUniversalSkill({
      scope: 'global',
      name: 'sample',
      description: 'Test',
      body: 'test',
    }),
  )
  const loading = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const turn = createPactSkillTurn({
    workspace: { globalSkillsDir, repository: db.pactSkillsRepository },
    sessionId,
    runId: randomUUID(),
    skills: [skill],
    pins: [],
    signal: new AbortController().signal,
    isCurrent: () => true,
    onLoaded: () => {
      loading.resolve()
      return release.promise
    },
  })
  const result = turn.port.readPactSkill({ name: skill.name })
  await loading.promise
  turn.revoke()
  expect((await result).ok).toBe(false)
  const reached = vi.fn<() => void>()
  void turn.settled.then(reached)
  await new Promise<void>((done) => setImmediate(done))
  expect(reached).not.toHaveBeenCalled()
  release.resolve()
  await turn.settled
})

it('restores a directory when the manifest changes at the delete rename boundary', async () => {
  const { conversation, globalSkillsDir } = await createFixture()
  const skill = unwrapOk(
    await conversation.createBlankUniversalSkill({
      scope: 'global',
      name: 'drift',
      description: 'Example',
      body: 'reviewed',
    }),
  )
  const dir = join(globalSkillsDir, 'drift')
  vi.mocked(rename).mockImplementationOnce(async (from, to) => {
    writeFileSync(join(dir, 'late.txt'), 'preserve')
    renameSync(from, to)
  })
  const result = await conversation.deleteUniversalSkill({
    scope: 'global',
    name: 'drift',
    expectedContentHash: skill.contentHash,
  })
  expect(unwrapErr(result).code).toBe('CONFLICT')
  expect(readFileSync(join(dir, 'late.txt'), 'utf8')).toBe('preserve')
  expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toContain('reviewed')
})

it.each(['delete', 'update', 'occupied'] as const)(
  'checks the moved proposal baseline and never overwrites a replacement (%s)',
  async (mode) => {
    const { db, conversation, globalSkillsDir, sessionId } = await createFixture()
    const name = 'moving'
    const skill = unwrapOk(
      await conversation.createBlankUniversalSkill({
        scope: 'global',
        name,
        description: 'before',
        body: 'before',
      }),
    )
    const dir = join(globalSkillsDir, name)
    const file = join(dir, 'SKILL.md')
    const original = readFileSync(file, 'utf8')
    const changed = original + '\nconcurrent edit'
    const content = original + '\nproposed edit'
    const proposal = db.pactSkillsRepository.createOrGetIdempotent({
      sessionId,
      runId: randomUUID(),
      nativeCallId: 'moving',
      scope: 'global',
      name,
      operation: mode === 'delete' ? 'delete' : 'update',
      requestHash: 'b'.repeat(64),
      expectedHash: skill.contentHash,
      proposedContent: mode === 'delete' ? null : content,
      proposedHash:
        mode === 'delete'
          ? null
          : validateUniversalSkill([{ path: 'SKILL.md', content }], name).contentHash!,
    })
    vi.mocked(rename).mockImplementationOnce(async (from, to) => {
      if (mode !== 'occupied') writeFileSync(file, changed)
      renameSync(from, to)
      if (mode === 'occupied') writeFileSync(file, changed)
    })
    const result = await conversation.resolveSkillChangeProposal({
      sessionId,
      proposalId: proposal.id,
      decision: 'confirm',
    })
    expect(unwrapErr(result).code).toBe(mode === 'occupied' ? 'UNCERTAIN' : 'CONFLICT')
    expect(readFileSync(file, 'utf8')).toBe(changed)
    const backup = join(globalSkillsDir, '.pact-staging-proposal-' + proposal.id, 'backup-SKILL.md')
    expect(existsSync(backup) ? readFileSync(backup, 'utf8') : null).toBe(
      mode === 'occupied' ? original : null,
    )
    expect(db.pactSkillsRepository.getById(proposal.id)?.status).toBe(
      mode === 'occupied' ? 'recovery_required' : 'conflict',
    )
  },
)
