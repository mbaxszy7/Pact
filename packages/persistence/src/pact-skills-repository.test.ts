import Database from 'better-sqlite3'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { it, expect } from 'vitest'

import { defaultBuiltInAdvisorRole, UNIVERSAL_SKILL_PROPOSAL_TTL_MS } from '@pact/contracts'

import { ConversationRepository } from './conversation-repository.js'
import { PactDatabase } from './pact-database.js'
import { schema } from './schema/index.js'

it('projects stale proposals behind active ones without writing on a read-only conversation read', async ({
  onTestFinished,
}) => {
  const dir = mkdtempSync(join(tmpdir(), 'pact-proposal-read-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const filePath = join(dir, 'pact.sqlite')
  const db = await PactDatabase.open({
    filePath,
    migrationsFolder: resolve(import.meta.dirname, '../drizzle'),
  })
  try {
    const projectId = randomUUID()
    const sessionId = randomUUID()
    const now = new Date()
    const createdAt = now.toISOString()
    db.projectCatalogRepository.add({
      id: projectId,
      name: 'Repo',
      directoryPath: dir,
      kind: 'directory',
      createdAt,
    })
    db.sessionRepository.create(
      { id: sessionId, projectId, title: 'Proposals', createdAt },
      {
        lead: { agentId: 'codex', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('claude')],
      },
    )
    const repo = db.pactSkillsRepository
    const stage = (name: string, time: Date) =>
      repo.createOrGetIdempotent(
        {
          sessionId,
          runId: randomUUID(),
          nativeCallId: name,
          operation: 'create',
          scope: 'global',
          name,
          requestHash: '1'.repeat(64),
          proposedHash: '2'.repeat(64),
          proposedContent: 'draft',
        },
        time,
      )
    const early = new Date(now.getTime() - 3 * UNIVERSAL_SKILL_PROPOSAL_TTL_MS)
    const applying = stage('applying', early)
    repo.claimApplying(applying.id, early)
    const pending = stage('pending', now)
    // Seed this last so no subsequent write expires it before the read.
    const stale = stage('stale', new Date(now.getTime() - 2 * UNIVERSAL_SKILL_PROPOSAL_TTL_MS))

    const reader = new Database(filePath, { readonly: true, fileMustExist: true })
    try {
      const conversations = new ConversationRepository(drizzle(reader, { schema }))
      expect(conversations.read(sessionId).skillChangeProposals).toMatchObject([
        { id: pending.id, status: 'pending' },
        { id: applying.id, status: 'applying' },
        { id: stale.id, status: 'expired', resolvedAt: stale.expiresAt },
      ])
      expect(repo.getById(stale.id)).toMatchObject({
        status: 'pending',
        resolvedAt: null,
        proposedContent: 'draft',
      })
    } finally {
      reader.close()
    }
  } finally {
    db.close()
  }
})
