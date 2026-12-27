import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  BUILTIN_ADVISOR_ROLE_ID,
  defaultBuiltInAdvisorRole,
  LEAD_ROLE_ID,
  type DefaultSessionSettings,
  type UniversalSkillRef,
} from '@pact/contracts'

import { PactDatabase } from './pact-database.js'

const migrationsFolder = resolve(import.meta.dirname, '../drizzle')
const tempDirs: string[] = []

async function openTempDb() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'pact-universal-skills-db-')))
  tempDirs.push(dir)
  const db = await PactDatabase.open({
    filePath: join(dir, 'pact.sqlite'),
    migrationsFolder,
  })
  const projectDir = join(dir, 'repo')
  mkdirSync(projectDir, { recursive: true })
  return { db, dir, projectDir }
}

function addProjectAndSession(
  db: PactDatabase,
  projectDir: string,
  title: string,
  settings: DefaultSessionSettings,
) {
  const now = new Date().toISOString()
  const projectId = randomUUID()
  db.projectCatalogRepository.add({
    id: projectId,
    name: 'Repo',
    directoryPath: projectDir,
    kind: 'directory',
    createdAt: now,
  })
  const sessionId = randomUUID()
  const created = db.sessionRepository.create(
    { id: sessionId, projectId, title, createdAt: now },
    settings,
  )
  return { projectId, session: created.session }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('Universal Skills persistence (migration 0152)', () => {
  it('persists pact_skill_preferences CRUD and validates hash/source bounds', async () => {
    const { db } = await openTempDb()
    try {
      const hashA = 'a'.repeat(64)
      const hashB = 'b'.repeat(64)

      const created = db.pactSkillsRepository.upsertApproval(
        'project:proj-1',
        'browser-check',
        hashA,
        {
          kind: 'local',
          installedAt: new Date().toISOString(),
        },
      )
      expect(created.enabled).toBe(true)
      expect(created.approvedContentHash).toBe(hashA)
      expect(created.source?.kind).toBe('local')

      const disabled = db.pactSkillsRepository.upsertEnabled(
        'project:proj-1',
        'browser-check',
        false,
      )
      expect(disabled.enabled).toBe(false)
      expect(disabled.approvedContentHash).toBe(hashA)

      const updated = db.pactSkillsRepository.upsertApproval(
        'project:proj-1',
        'browser-check',
        hashB,
      )
      expect(updated.approvedContentHash).toBe(hashB)
      expect(updated.enabled).toBe(false)

      const listed = db.pactSkillsRepository.listByScopeKey('project:proj-1')
      expect(listed.map((row) => row.name)).toEqual(['browser-check'])

      expect(db.pactSkillsRepository.deletePreference('project:proj-1', 'browser-check')).toBe(true)
      expect(db.pactSkillsRepository.get('project:proj-1', 'browser-check')).toBeUndefined()
    } finally {
      db.close()
    }
  })

  it('enforces idempotency, conflict detection, CAS claimApplying, and content scrub on settlement/expiry', async () => {
    const { db, projectDir } = await openTempDb()
    try {
      const { projectId, session } = addProjectAndSession(
        db,
        projectDir,
        'Skill Proposal Session',
        {
          lead: { agentId: 'codex', model: null, effort: null, speed: 'native' },
          roles: [defaultBuiltInAdvisorRole('claude')],
        },
      )

      const baseTime = new Date('2026-12-27T00:00:00.000Z')
      const reqHash = '1'.repeat(64)
      const propHash = '2'.repeat(64)
      const first = db.pactSkillsRepository.createOrGetIdempotent(
        {
          sessionId: session.id,
          runId: randomUUID(),
          nativeCallId: 'call-1',
          operation: 'create',
          scope: 'global',
          name: 'audit-flow',
          expectedHash: null,
          proposedHash: propHash,
          proposedContent: '---\nname: audit-flow\ndescription: Audit flow.\n---\nBody',
          requestHash: reqHash,
        },
        baseTime,
      )
      expect(first.status).toBe('pending')
      expect(first.proposedContent).toContain('audit-flow')

      const replay = db.pactSkillsRepository.createOrGetIdempotent(
        {
          sessionId: session.id,
          runId: first.runId,
          nativeCallId: 'call-1',
          operation: 'create',
          scope: 'global',
          name: 'audit-flow',
          expectedHash: null,
          proposedHash: propHash,
          proposedContent: '---\nname: audit-flow\ndescription: Audit flow.\n---\nBody',
          requestHash: reqHash,
        },
        baseTime,
      )
      expect(replay.id).toBe(first.id)

      expect(() =>
        db.pactSkillsRepository.createOrGetIdempotent(
          {
            sessionId: session.id,
            runId: first.runId,
            nativeCallId: 'call-1',
            operation: 'create',
            scope: 'global',
            name: 'audit-flow',
            expectedHash: null,
            proposedHash: '3'.repeat(64),
            proposedContent: '---\nname: audit-flow\ndescription: Different.\n---\nBody',
            requestHash: '4'.repeat(64),
          },
          baseTime,
        ),
      ).toThrow(/Conflicting Skill proposal/u)

      const claimed = db.pactSkillsRepository.claimApplying(
        first.id,
        new Date('2026-12-27T00:05:00.000Z'),
      )
      expect(claimed?.status).toBe('applying')
      expect(
        db.pactSkillsRepository.claimApplying(first.id, new Date('2026-12-27T00:05:01.000Z')),
      ).toBeUndefined()

      const settled = db.pactSkillsRepository.settleProposal(
        first.id,
        'applied',
        null,
        new Date('2026-12-27T00:05:02.000Z'),
      )
      expect(settled?.status).toBe('applied')
      expect(settled?.proposedContent).toBeNull()
      expect(settled?.resolvedAt).toBeTruthy()

      const second = db.pactSkillsRepository.createOrGetIdempotent(
        {
          sessionId: session.id,
          runId: randomUUID(),
          nativeCallId: 'call-2',
          operation: 'create',
          scope: 'project',
          projectId,
          name: 'proj-helper',
          expectedHash: null,
          proposedHash: propHash,
          proposedContent: '---\nname: proj-helper\ndescription: Helper.\n---\nBody',
          requestHash: reqHash,
        },
        baseTime,
      )
      const afterExpiry = new Date('2026-12-27T00:35:00.000Z')
      expect(db.pactSkillsRepository.expireStaleProposals(afterExpiry)).toBe(1)
      const expiredRow = db.pactSkillsRepository.getById(second.id)
      expect(expiredRow?.status).toBe('expired')
      expect(expiredRow?.proposedContent).toBeNull()

      // Regression guard (M1 F2): active-target uniqueness (case-insensitive) + pending -> conflict/failed transitions.
      const third = db.pactSkillsRepository.createOrGetIdempotent(
        {
          sessionId: session.id,
          runId: randomUUID(),
          nativeCallId: 'call-3',
          operation: 'create',
          scope: 'project',
          projectId,
          name: 'Proj-Helper',
          expectedHash: null,
          proposedHash: propHash,
          proposedContent: '---\nname: Proj-Helper\ndescription: Helper.\n---\nBody',
          requestHash: reqHash,
        },
        afterExpiry,
      )
      expect(() =>
        db.pactSkillsRepository.createOrGetIdempotent(
          {
            sessionId: session.id,
            runId: randomUUID(),
            nativeCallId: 'call-4',
            operation: 'create',
            scope: 'project',
            projectId,
            name: 'proj-helper',
            expectedHash: null,
            proposedHash: propHash,
            proposedContent: '---\nname: proj-helper\ndescription: Duplicate.\n---\nBody',
            requestHash: '5'.repeat(64),
          },
          afterExpiry,
        ),
      ).toThrow(/already has an active|conflict|pending/iu)

      const conflicted = db.pactSkillsRepository.settleProposal(
        third.id,
        'conflict',
        'Workspace changed',
        new Date('2026-12-27T00:36:00.000Z'),
      )
      expect(conflicted?.status).toBe('conflict')
      expect(conflicted?.proposedContent).toBeNull()

      // After settlement, the same target can accept a new proposal.
      const fourth = db.pactSkillsRepository.createOrGetIdempotent(
        {
          sessionId: session.id,
          runId: randomUUID(),
          nativeCallId: 'call-5',
          operation: 'create',
          scope: 'project',
          projectId,
          name: 'proj-helper',
          expectedHash: null,
          proposedHash: propHash,
          proposedContent: '---\nname: proj-helper\ndescription: Re-proposed.\n---\nBody',
          requestHash: '6'.repeat(64),
        },
        new Date('2026-12-27T00:37:00.000Z'),
      )
      const failedPending = db.pactSkillsRepository.settleProposal(
        fourth.id,
        'failed',
        'Session archived',
        new Date('2026-12-27T00:38:00.000Z'),
      )
      expect(failedPending?.status).toBe('failed')
      expect(failedPending?.proposedContent).toBeNull()
    } finally {
      db.close()
    }
  })

  it('persists pinnedSkills on Lead & Roles, bumps definitionRevision only on set changes, preserves pins across CLI switch, and clones to Side Chats', async () => {
    const { db, projectDir } = await openTempDb()
    try {
      const pinA: UniversalSkillRef = { scope: 'global', name: 'ui-atelier' }
      const pinB: UniversalSkillRef = { scope: 'project', name: 'browser-check' }

      const savedApp = db.defaultSessionSettingsRepository.save({
        lead: {
          agentId: 'codex',
          model: null,
          effort: null,
          speed: 'native',
          pinnedSkills: [pinA],
        },
        roles: [{ ...defaultBuiltInAdvisorRole('claude'), pinnedSkills: [pinA] }],
      })
      expect(savedApp.settings.lead.pinnedSkills).toEqual([pinA])
      expect(savedApp.settings.roles[0]?.pinnedSkills).toEqual([pinA])

      const customRoleId = randomUUID()
      const { session } = addProjectAndSession(db, projectDir, 'Pin Lifecycle', {
        lead: {
          agentId: 'codex',
          model: null,
          effort: null,
          speed: 'native',
          pinnedSkills: [pinA],
        },
        roles: [
          { ...defaultBuiltInAdvisorRole('claude'), pinnedSkills: [pinA] },
          {
            id: customRoleId,
            slug: 'frontend',
            isBuiltin: false,
            displayName: 'Frontend',
            specialty: 'UI engineering',
            capability: 'write',
            agentId: 'claude',
            model: null,
            effort: null,
            speed: 'native',
            instructions: '',
            position: 1,
            pinnedSkills: [pinA, pinB],
          },
        ],
      })
      const initialFrontend = session.settings.roles.find((r) => r.slug === 'frontend')!
      const frontendId = initialFrontend.id
      expect(initialFrontend.pinnedSkills).toEqual([pinA, pinB])
      expect(initialFrontend.definitionRevision).toBe(1)

      // Reordering pinnedSkills alone MUST NOT bump definitionRevision.
      const reordered = db.sessionRepository.saveSettings(
        session.id,
        {
          lead: session.settings.lead,
          roles: session.settings.roles.map((r) =>
            r.id === frontendId ? { ...r, pinnedSkills: [pinB, pinA] } : r,
          ),
        },
        session.settingsRevision,
      )
      const afterReorder = reordered.session.settings.roles.find((r) => r.id === frontendId)!
      expect(afterReorder.definitionRevision).toBe(1)

      // Changing pin set bumps definitionRevision; switching CLI preserves pinnedSkills.
      const switched = db.sessionRepository.saveSettings(
        session.id,
        {
          lead: reordered.session.settings.lead,
          roles: reordered.session.settings.roles.map((r) =>
            r.id === frontendId
              ? Object.assign({}, r, { agentId: 'agy' as const, pinnedSkills: [pinB] })
              : r,
          ),
        },
        reordered.session.settingsRevision,
      )
      const afterSwitch = switched.session.settings.roles.find((r) => r.id === frontendId)!
      expect(afterSwitch.agentId).toBe('agy')
      expect(afterSwitch.pinnedSkills).toEqual([pinB])
      expect(afterSwitch.definitionRevision).toBe(2)

      // Side Chat clones active roles & pinnedSkills atomically.
      const sideChat = db.conversationRepository.createSideChat({
        parentSessionId: session.id,
        origin: 'btw',
        operationId: randomUUID(),
      })
      const sideSession = db.sessionRepository.find(sideChat.sideChat.id)!
      expect(sideSession.settings.lead.pinnedSkills).toEqual([pinA])
      const sideAdvisor = sideSession.settings.roles.find((r) => r.id === BUILTIN_ADVISOR_ROLE_ID)!
      const sideFrontend = sideSession.settings.roles.find((r) => r.slug === 'frontend')!
      expect(sideAdvisor.pinnedSkills).toEqual([pinA])
      expect(sideFrontend.pinnedSkills).toEqual([pinB])

      // Fork (commitFork) preserves Lead & Roles pinnedSkills atomically.
      const drafts = db.conversationRepository.readPage({ scope: 'drafts', sessionId: session.id })
      if (drafts.scope !== 'drafts') throw new Error('Missing drafts revision')
      const latestBeforeRun = db.sessionRepository.find(session.id)!
      const run = db.conversationRepository.beginRun({
        sessionId: session.id,
        clientMessageId: randomUUID(),
        content: 'Check fork pinning',
        commentIds: [],
        expectedCommentsRevision: drafts.commentsRevision,
        agentId: 'codex',
        roleId: LEAD_ROLE_ID,
        roleCapability: 'write',
        turnWriteAccess: 'write',
        rolePersistence: 'persistent',
        model: null,
        effort: null,
        settingsRevision: latestBeforeRun.settingsRevision,
      }).run
      const nativeTurnId = 'native-turn-fork-1'
      db.conversationRepository.applyEvent(session.id, run.id, {
        agentId: 'codex',
        type: 'session.started',
        nativeSessionId: 'codex-thread-fork-1',
      })
      db.conversationRepository.applyEvent(session.id, run.id, {
        agentId: 'codex',
        type: 'turn.started',
        turnId: nativeTurnId,
      })
      db.conversationRepository.applyEvent(session.id, run.id, {
        agentId: 'codex',
        type: 'text.completed',
        turnId: nativeTurnId,
        outputId: 'out-1',
        text: 'Pinned skills verified.',
      })
      db.conversationRepository.applyEvent(session.id, run.id, {
        agentId: 'codex',
        type: 'turn.completed',
        turnId: nativeTurnId,
        outcome: 'completed',
      })
      db.conversationRepository.recordNativeEffects(run.id, 'settled')
      const assistantMsgId = db.conversationRepository.findRun(run.id)!.responseMessageId!
      const latestSource = db.sessionRepository.find(session.id)!
      const forkSource = db.conversationRepository.selectForkSource(
        session.id,
        assistantMsgId,
        latestSource.settings,
        latestSource.settingsRevision,
      )
      const committedFork = db.conversationRepository.commitFork(
        randomUUID(),
        forkSource,
        {
          codex: {
            nativeSessionId: 'codex-thread-fork-1',
            nativeCutId: nativeTurnId,
            nativeTurnId,
            bindingGeneration: 1,
            throughSequence: forkSource.prepared.sequence,
            deliveryCursor: forkSource.prepared.sequence,
            prefixHash: 'a'.repeat(64),
            prefixRecords: 2,
            prefixBytes: 128,
          },
        },
        ['codex'],
      )
      const forkedSession = db.sessionRepository.find(committedFork.sessionId)!
      expect(forkedSession.settings.lead.pinnedSkills).toEqual([pinA])
      expect(
        forkedSession.settings.roles.find((r) => r.id === BUILTIN_ADVISOR_ROLE_ID)?.pinnedSkills,
      ).toEqual([pinA])
      expect(forkedSession.settings.roles.find((r) => r.slug === 'frontend')?.pinnedSkills).toEqual(
        [pinB],
      )
    } finally {
      db.close()
    }
  })
})
