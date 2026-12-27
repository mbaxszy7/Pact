import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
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

const migrationsFolder = resolve(
  import.meta.dirname,
  '../../../../../../packages/persistence/drizzle',
)

const PINNED_SHA = '0123456789abcdef0123456789abcdef01234567'
const BLOB_SKILL_SHA = '1111111111111111111111111111111111111111'
const BLOB_REF_SHA = '2222222222222222222222222222222222222222'
const BLOB_SCRIPT_SHA = '3333333333333333333333333333333333333333'

const activeFixtures: Array<{
  db: PactDatabase
  conversation: Conversation
  workspaceChanges: WorkspaceChanges
  dir: string
}> = []

function unwrapOk<T>(result: RpcResult<T>): T {
  expect(result.ok).toBe(true)
  if (!result.ok) {
    throw new Error(`Expected ok RPC, got ${result.error.code}: ${result.error.message}`)
  }
  return result.value
}

function unwrapErr(result: RpcResult<unknown>): AppError {
  expect(result.ok).toBe(false)
  if (result.ok) throw new Error('Expected error RPC, got ok')
  return result.error
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

async function createFixture(fetchImpl: typeof fetch) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pact-skills-m5-')))
  const globalSkillsDir = join(dir, 'user-data', 'skills')
  const projectDir = join(dir, 'repo')
  mkdirSync(globalSkillsDir, { recursive: true })
  mkdirSync(projectDir, { recursive: true })

  const db = await PactDatabase.open({ filePath: ':memory:', migrationsFolder })
  const createdAt = '2026-12-27T00:00:00.000Z'
  const projectId = randomUUID()
  const sessionId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'M5 Repo',
    directoryPath: projectDir,
    kind: 'directory',
    createdAt,
  })
  db.sessionRepository.create(
    { id: sessionId, projectId, title: 'M5 Session', createdAt },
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
    { globalSkillsDir, repository: db.pactSkillsRepository, fetchImpl },
  )
  activeFixtures.push({ db, conversation, workspaceChanges, dir })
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
        await f.workspaceChanges.dispose()
      } finally {
        f.db.close()
        rmSync(f.dir, { recursive: true, force: true })
      }
    }),
  )
  vi.restoreAllMocks()
})

describe('M5 Deterministic GitHub Trees+Blobs & skills.sh Remote Import (R12)', () => {
  it('imports GitHub tree URL and skills.sh URL deterministically with SHA pinning, concurrency <= 3, redirect=error, zero re-fetch on install, and persisted provenance', async () => {
    const skillMd =
      '---\nname: browser-check\ndescription: Verify layout via Playwright.\n---\n# Browser Check\n'
    const refMd = '# Breakpoints\n- 1280px\n'
    const scriptSh = '#!/bin/sh\necho check\n'

    const seenUrls: string[] = []
    let activeBlobFetches = 0
    let maxBlobConcurrency = 0

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      seenUrls.push(url)
      expect(init?.redirect).toBe('error')

      if (url === 'https://api.github.com/repos/acme/skills-kit') {
        return jsonResponse({ default_branch: 'main' })
      }
      if (url === 'https://api.github.com/repos/acme/skills-kit/commits/main') {
        return jsonResponse({ sha: PINNED_SHA })
      }
      if (
        url === `https://api.github.com/repos/acme/skills-kit/git/trees/${PINNED_SHA}?recursive=1`
      ) {
        return jsonResponse({
          sha: PINNED_SHA,
          truncated: false,
          tree: [
            {
              path: 'skills/browser-check/SKILL.md',
              mode: '100644',
              type: 'blob',
              sha: BLOB_SKILL_SHA,
              size: Buffer.byteLength(skillMd),
            },
            {
              path: 'skills/browser-check/references/breakpoints.md',
              mode: '100644',
              type: 'blob',
              sha: BLOB_REF_SHA,
              size: Buffer.byteLength(refMd),
            },
            {
              path: 'skills/browser-check/scripts/run.sh',
              mode: '100755',
              type: 'blob',
              sha: BLOB_SCRIPT_SHA,
              size: Buffer.byteLength(scriptSh),
            },
          ],
        })
      }
      if (url.includes('/git/blobs/')) {
        activeBlobFetches += 1
        maxBlobConcurrency = Math.max(maxBlobConcurrency, activeBlobFetches)
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 15))
        activeBlobFetches -= 1
        if (url.endsWith(BLOB_SKILL_SHA)) {
          return jsonResponse({
            sha: BLOB_SKILL_SHA,
            encoding: 'base64',
            size: Buffer.byteLength(skillMd),
            content: Buffer.from(skillMd).toString('base64'),
          })
        }
        if (url.endsWith(BLOB_REF_SHA)) {
          return jsonResponse({
            sha: BLOB_REF_SHA,
            encoding: 'base64',
            size: Buffer.byteLength(refMd),
            content: Buffer.from(refMd).toString('base64'),
          })
        }
        if (url.endsWith(BLOB_SCRIPT_SHA)) {
          return jsonResponse({
            sha: BLOB_SCRIPT_SHA,
            encoding: 'base64',
            size: Buffer.byteLength(scriptSh),
            content: Buffer.from(scriptSh).toString('base64'),
          })
        }
      }
      return jsonResponse({ message: 'Not Found' }, 404)
    }

    const { db, conversation, globalSkillsDir, projectDir, projectId } =
      await createFixture(mockFetch)

    // 1. GitHub tree URL -> global install
    const ghReview = unwrapOk(
      await conversation.inspectRemoteSkillUrl({
        targetScope: 'global',
        url: 'https://github.com/acme/skills-kit/tree/main/skills/browser-check',
      }),
    )
    expect(ghReview.sourceKind).toBe('github')
    expect(ghReview.sourceRepo).toBe('acme/skills-kit')
    expect(ghReview.sourceCommit).toBe(PINNED_SHA)
    expect(ghReview.name).toBe('browser-check')
    expect(ghReview.hasScripts).toBe(true)
    expect(ghReview.files).toEqual(['SKILL.md', 'references/breakpoints.md', 'scripts/run.sh'])
    expect(maxBlobConcurrency).toBeLessThanOrEqual(3)

    // Install MUST use exact frozen bytes with ZERO extra network fetches!
    const fetchCountBeforeInstall = seenUrls.length
    const installedGlobal = unwrapOk(
      await conversation.installReviewedSkill({
        targetScope: 'global',
        reviewId: ghReview.reviewId,
      }),
    )
    expect(seenUrls.length).toBe(fetchCountBeforeInstall)
    expect(installedGlobal.source?.kind).toBe('github')
    expect(installedGlobal.source?.repo).toBe('acme/skills-kit')
    expect(installedGlobal.source?.commit).toBe(PINNED_SHA)
    expect(readFileSync(join(globalSkillsDir, 'browser-check', 'SKILL.md'), 'utf8')).toBe(skillMd)
    expect(
      readFileSync(join(globalSkillsDir, 'browser-check', 'references', 'breakpoints.md'), 'utf8'),
    ).toBe(refMd)

    // 2. skills.sh URL -> deterministic GitHub API resolution (ZERO skills.sh HTML fetch!) -> project install
    const shReview = unwrapOk(
      await conversation.inspectRemoteSkillUrl({
        targetScope: 'project',
        projectId,
        url: 'https://skills.sh/acme/skills-kit/browser-check',
      }),
    )
    expect(shReview.sourceKind).toBe('skills_sh')
    expect(shReview.sourceCommit).toBe(PINNED_SHA)
    expect(seenUrls.some((u) => u.includes('skills.sh'))).toBe(false)

    const installedProject = unwrapOk(
      await conversation.installReviewedSkill({
        targetScope: 'project',
        projectId,
        reviewId: shReview.reviewId,
      }),
    )
    expect(installedProject.source?.kind).toBe('skills_sh')
    expect(
      readFileSync(join(projectDir, '.agents', 'skills', 'browser-check', 'SKILL.md'), 'utf8'),
    ).toBe(skillMd)
    expect(
      db.pactSkillsRepository.get(`project:${projectId}`, 'browser-check')?.source?.commit,
    ).toBe(PINNED_SHA)
  })

  it('fails closed on truncated trees, symlinks, submodules, >32 files, oversized blobs, bad URLs, and remoteRestricted (R12)', async () => {
    let mode: 'truncated' | 'symlink' | 'submodule' | 'too_many' | 'oversized' = 'truncated'
    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.endsWith('/commits/main')) return jsonResponse({ sha: PINNED_SHA })
      if (url.includes('/git/trees/')) {
        if (mode === 'truncated') {
          return jsonResponse({ sha: PINNED_SHA, truncated: true, tree: [] })
        }
        if (mode === 'symlink') {
          return jsonResponse({
            sha: PINNED_SHA,
            truncated: false,
            tree: [
              {
                path: 'skills/bad/SKILL.md',
                mode: '100644',
                type: 'blob',
                sha: BLOB_SKILL_SHA,
                size: 80,
              },
              {
                path: 'skills/bad/references/link.md',
                mode: '120000',
                type: 'blob',
                sha: BLOB_REF_SHA,
                size: 20,
              },
            ],
          })
        }
        if (mode === 'submodule') {
          return jsonResponse({
            sha: PINNED_SHA,
            truncated: false,
            tree: [
              {
                path: 'skills/bad/SKILL.md',
                mode: '100644',
                type: 'blob',
                sha: BLOB_SKILL_SHA,
                size: 80,
              },
              {
                path: 'skills/bad/sub',
                mode: '160000',
                type: 'commit',
                sha: BLOB_REF_SHA,
              },
            ],
          })
        }
        if (mode === 'too_many') {
          const tree = [
            {
              path: 'skills/bad/SKILL.md',
              mode: '100644',
              type: 'blob',
              sha: BLOB_SKILL_SHA,
              size: 80,
            },
          ]
          for (let i = 0; i < 33; i += 1) {
            tree.push({
              path: `skills/bad/references/f-${i}.md`,
              mode: '100644',
              type: 'blob',
              sha: BLOB_REF_SHA,
              size: 10,
            })
          }
          return jsonResponse({ sha: PINNED_SHA, truncated: false, tree })
        }
        return jsonResponse({
          sha: PINNED_SHA,
          truncated: false,
          tree: [
            {
              path: 'skills/bad/SKILL.md',
              mode: '100644',
              type: 'blob',
              sha: BLOB_SKILL_SHA,
              size: 130 * 1024,
            },
          ],
        })
      }
      return jsonResponse({ message: 'Not Found' }, 404)
    }

    const { conversation } = await createFixture(mockFetch)
    const targetUrl = 'https://github.com/acme/repo/tree/main/skills/bad'

    // Remote Control MUST fail closed with PERMISSION_DENIED
    expect(
      unwrapErr(
        await conversation.inspectRemoteSkillUrl(
          { targetScope: 'global', url: targetUrl },
          { remoteRestricted: true },
        ),
      ).code,
    ).toBe('PERMISSION_DENIED')

    // Untrusted / non-HTTPS / traversal / credential URLs rejected before network
    const runBadUrl = async (url: string) => {
      expect(
        unwrapErr(await conversation.inspectRemoteSkillUrl({ targetScope: 'global', url })).code,
      ).toBe('VALIDATION')
    }
    await runBadUrl('http://github.com/acme/repo/tree/main/skills/bad')
    await runBadUrl('https://evil.example.com/acme/repo/tree/main/skills/bad')
    await runBadUrl('https://user:pass@github.com/acme/repo/tree/main/skills/bad')
    await runBadUrl('https://github.com/acme/repo/tree/main/skills/../escape')

    // Truncated tree, symlink, submodule, >32 files, >128 KiB SKILL.md all fail closed
    const runMode = async (m: typeof mode) => {
      mode = m
      expect(
        unwrapErr(
          await conversation.inspectRemoteSkillUrl({ targetScope: 'global', url: targetUrl }),
        ).code,
      ).toBe('VALIDATION')
    }
    await runMode('truncated')
    await runMode('symlink')
    await runMode('submodule')
    await runMode('too_many')
    await runMode('oversized')
  })
})
