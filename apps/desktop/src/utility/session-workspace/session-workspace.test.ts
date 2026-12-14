import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  defaultBuiltInSessionAdvisorRole,
  type AgentModelCatalog,
  type DefaultSessionSettings as SettingsModel,
  type SessionSettings,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import type { DefaultSessionSettings } from '../default-session-settings/default-session-settings'

import {
  applyLiveBackgroundSessionActivity,
  decorateSessionCatalogPushEvent,
} from '../conversation/conversation-admission-gate'
import { SessionWorkspace } from './session-workspace'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')

const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeCatalog(agentId: 'claude' | 'codex' | 'agy'): AgentModelCatalog {
  return {
    agentId,
    status: 'available',
    models: [],
    checkedAt: '2026-11-19T00:00:00.000Z',
  }
}

describe('SessionWorkspace Lead + Custom Roles settings', () => {
  it('switches Lead CLI when idle, resets retiring Full access to Ask, and returns CONFLICT when blocked by an active run', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pact-session-workspace-'))
    tempDirs.push(dir)
    const db = await PactDatabase.open({
      filePath: join(dir, 'pact.sqlite'),
      migrationsFolder,
    })

    try {
      const projectId = randomUUID()
      const now = '2026-11-19T06:00:00.000Z'
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Workspace Project',
        directoryPath: dir,
        kind: 'directory',
        createdAt: now,
      })

      const baseSettings: SettingsModel = {
        lead: { agentId: 'claude', model: null, effort: null, speed: 'fast' },
        roles: [defaultBuiltInAdvisorRole('codex')],
      }

      const created = db.sessionRepository.create(
        {
          id: randomUUID(),
          projectId,
          title: 'Main Session',
          createdAt: now,
        },
        baseSettings,
      )
      const sessionId = created.session.id

      db.sessionRepository.savePermission({
        sessionId,
        agentId: 'claude',
        mode: 'full',
        expectedRevision: 1,
        confirmedFullAccess: true,
      })
      db.sessionRepository.saveSpeed({
        sessionId,
        agentId: 'claude',
        speed: 'fast',
        expectedRevision: 2,
      })

      const nativeMetadataChanged = vi.fn<() => void>()
      const validator: Pick<DefaultSessionSettings, 'validateSettings'> = {
        validateSettings: async () => ({
          ok: true,
          value: {
            modelCatalogs: {
              claude: makeCatalog('claude'),
              codex: makeCatalog('codex'),
              agy: makeCatalog('agy'),
            },
          },
        }),
      }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal validated DefaultSessionSettings double for SessionWorkspace unit test.
      const defaultSettings = validator as DefaultSessionSettings

      const workspace = new SessionWorkspace(
        db.projectCatalogRepository,
        db.sessionRepository,
        defaultSettings,
        undefined,
        nativeMetadataChanged,
      )

      const switchLeadToAgy: SettingsModel = {
        lead: { agentId: 'agy', model: null, effort: null, speed: 'native' },
        roles: [defaultBuiltInAdvisorRole('claude')],
      }
      const saved = await workspace.saveSettings({ sessionId, settings: switchLeadToAgy })
      expect(saved.ok).toBe(true)
      if (!saved.ok) throw new Error(saved.error.message)
      expect(saved.value.catalogChange.session.settings.lead.agentId).toBe('agy')
      expect(saved.value.catalogChange.session.settings.lead.permissionMode).toBe('ask')
      expect(saved.value.catalogChange.session.settings.roles[0]?.agentId).toBe('claude')
      expect(nativeMetadataChanged).toHaveBeenCalledTimes(1)

      // Start an active run and verify switching Lead returns CONFLICT instead of INTERNAL.
      const draftPage = db.conversationRepository.readPage({ scope: 'drafts', sessionId })
      if (draftPage.scope !== 'drafts') throw new Error('Expected drafts page')
      const started = db.conversationRepository.beginRun({
        sessionId,
        clientMessageId: randomUUID(),
        content: 'Run active work',
        expectedCommentsRevision: draftPage.commentsRevision,
        commentIds: [],
        agentId: 'agy',
        settingsRevision: saved.value.catalogChange.session.settingsRevision,
        model: null,
        effort: null,
      })
      expect(started.run.status).toBe('starting')

      const blocked = await workspace.saveSettings({
        sessionId,
        settings: baseSettings,
      })
      expect(blocked.ok).toBe(false)
      if (blocked.ok) throw new Error('Expected CONFLICT')
      expect(blocked.error.code).toBe('CONFLICT')
      expect(blocked.error.message).toBe(
        'Wait until the current Agent turn finishes before replacing an Agent in this Session.',
      )
    } finally {
      db.close()
    }
  })

  it('forwards configured agents (or explicit requestedAgents override) to DefaultSessionSettings.loadEditorState', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pact-session-workspace-load-'))
    tempDirs.push(dir)
    const db = await PactDatabase.open({
      filePath: join(dir, 'pact.sqlite'),
      migrationsFolder,
    })

    try {
      const projectId = randomUUID()
      const now = '2026-11-19T06:00:00.000Z'
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Catalog Pair Project',
        directoryPath: dir,
        kind: 'directory',
        createdAt: now,
      })

      const created = db.sessionRepository.create(
        {
          id: randomUUID(),
          projectId,
          title: 'Claude + Agy Session',
          createdAt: now,
        },
        {
          lead: { agentId: 'claude', model: null, effort: null, speed: 'native' },
          roles: [defaultBuiltInAdvisorRole('agy')],
        },
      )

      const loadEditorState = vi.fn<DefaultSessionSettings['loadEditorState']>(
        async (_workingDirectory, requestedAgents) => ({
          ok: true,
          value: {
            current: {
              settings: created.session.settings,
              updatedAt: now,
            },
            modelCatalogs: {
              claude: makeCatalog('claude'),
              codex: requestedAgents?.includes('codex')
                ? makeCatalog('codex')
                : {
                    agentId: 'codex',
                    status: 'unavailable',
                    models: [],
                    checkedAt: now,
                    detail: 'Select Codex for the Lead or a custom role to load its models.',
                  },
              agy: requestedAgents?.includes('agy')
                ? makeCatalog('agy')
                : {
                    agentId: 'agy',
                    status: 'unavailable',
                    models: [],
                    checkedAt: now,
                    detail: 'Select Antigravity for the Lead or a custom role to load its models.',
                  },
            },
          },
        }),
      )
      const loader: Pick<DefaultSessionSettings, 'loadEditorState'> = { loadEditorState }
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal loadEditorState double for SessionWorkspace unit test.
      const defaultSettings = loader as DefaultSessionSettings

      const workspace = new SessionWorkspace(
        db.projectCatalogRepository,
        db.sessionRepository,
        defaultSettings,
      )

      // 1. Opening Session settings without explicit requestedAgents passes configured agents ['claude', 'agy']
      const loadedSession = await workspace.loadSettings({ sessionId: created.session.id })
      expect(loadedSession.ok).toBe(true)
      if (!loadedSession.ok) throw new Error(loadedSession.error.message)
      expect(loadEditorState).toHaveBeenLastCalledWith(dir, ['claude', 'agy'])
      expect(loadedSession.value.modelCatalogs.agy?.status).toBe('available')

      // 2. Switching agents passes explicit requestedAgents override
      const loadedOverride = await workspace.loadSettings({
        sessionId: created.session.id,
        requestedAgents: ['claude', 'codex'],
      })
      expect(loadedOverride.ok).toBe(true)
      if (!loadedOverride.ok) throw new Error(loadedOverride.error.message)
      expect(loadEditorState).toHaveBeenLastCalledWith(dir, ['claude', 'codex'])
      expect(loadedOverride.value.modelCatalogs.codex.status).toBe('available')

      // 3. Preparing Session creation forwards optional requestedAgents
      const prepared = await workspace.prepareCreation(projectId, ['codex', 'agy'])
      expect(prepared.ok).toBe(true)
      expect(loadEditorState).toHaveBeenLastCalledWith(dir, ['codex', 'agy'])

      // 4. Loading frozen Side Chat settings skips DefaultSessionSettings model catalog probes completely
      const sideChat = db.conversationRepository.createSideChat({
        operationId: randomUUID(),
        parentSessionId: created.session.id,
        origin: 'btw',
      }).sideChat
      const callsBeforeSideChat = loadEditorState.mock.calls.length
      const loadedSideChat = await workspace.loadSettings({ sessionId: sideChat.id })
      expect(loadedSideChat.ok).toBe(true)
      if (!loadedSideChat.ok) throw new Error(loadedSideChat.error.message)
      expect(loadedSideChat.value.session.id).toBe(sideChat.id)
      expect(loadedSideChat.value.session.parentSessionId).toBe(created.session.id)
      expect(loadEditorState.mock.calls.length).toBe(callsBeforeSideChat)
    } finally {
      db.close()
    }
  })

  it('validates session settings through DefaultSessionSettings and preserves Lead permissionMode and speed when omitted', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pact-session-workspace-preserve-'))
    tempDirs.push(dir)
    const db = await PactDatabase.open({
      filePath: join(dir, 'pact.sqlite'),
      migrationsFolder,
    })

    try {
      const projectId = randomUUID()
      const now = '2026-11-19T06:00:00.000Z'
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Preserve Lead Settings Project',
        directoryPath: dir,
        kind: 'directory',
        createdAt: now,
      })

      const initialSettings: SettingsModel = {
        lead: { agentId: 'claude', model: 'claude-sonnet-4-6', effort: 'high', speed: 'native' },
        roles: [defaultBuiltInAdvisorRole('codex')],
      }
      const created = db.sessionRepository.create(
        { id: randomUUID(), projectId, title: 'Lead Settings Session', createdAt: now },
        initialSettings,
      )
      const sessionId = created.session.id
      db.sessionRepository.saveSpeed({
        sessionId,
        agentId: 'claude',
        speed: 'fast',
        expectedRevision: 1,
      })

      let shouldFailValidation = false
      const validateSettings = vi.fn<DefaultSessionSettings['validateSettings']>(async () =>
        shouldFailValidation
          ? {
              ok: false,
              error: {
                code: 'RUNTIME_UNAVAILABLE',
                message: 'Claude Code must be ready before saving.',
              },
            }
          : {
              ok: true,
              value: {
                modelCatalogs: {
                  claude: makeCatalog('claude'),
                  codex: makeCatalog('codex'),
                  agy: makeCatalog('agy'),
                },
              },
            },
      )
      const settingsDouble: Pick<DefaultSessionSettings, 'validateSettings'> = {
        validateSettings,
      }
      const workspace = new SessionWorkspace(
        db.projectCatalogRepository,
        db.sessionRepository,
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Focused DefaultSessionSettings double.
        settingsDouble as DefaultSessionSettings,
      )

      const saved = await workspace.saveSettings({
        sessionId,
        settings: {
          lead: { agentId: 'claude', model: 'claude-sonnet-4-6', effort: 'medium' },
          roles: [defaultBuiltInAdvisorRole('agy')],
        },
      })
      expect(saved.ok).toBe(true)
      if (!saved.ok) throw new Error(saved.error.message)
      expect(saved.value.catalogChange.session.settings.lead.speed).toBe('fast')
      expect(saved.value.catalogChange.session.settings.lead.effort).toBe('medium')

      shouldFailValidation = true
      const rejected = await workspace.saveSettings({
        sessionId,
        settings: {
          lead: { agentId: 'claude', model: 'claude-sonnet-4-6', effort: 'high' },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      })
      expect(rejected).toEqual({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Claude Code must be ready before saving.' },
      })
    } finally {
      db.close()
    }
  })

  it('delivers session-settings.save.response and reconciles retired Full access even on UNCERTAIN save or throwing reconcileSessionSettingsChanged', async () => {
    const { EventEmitter } = await import('node:events')
    const memoryWorkspaceDir = mkdtempSync(join(tmpdir(), `pact-workspace-memory-${randomUUID()}`))
    const exactDir = join(tmpdir(), `pact-workspace-memory-${randomUUID()}`)
    rmSync(memoryWorkspaceDir, { recursive: true, force: true })
    const { mkdirSync } = await import('node:fs')
    mkdirSync(exactDir, { recursive: true })
    tempDirs.push(exactDir)

    const prevArgv = [...process.argv]
    const prevParentPort = Reflect.get(process, 'parentPort')
    const posted: Array<Record<string, unknown>> = []

    class FakeParentPort extends EventEmitter {
      postMessage(message: Record<string, unknown>): void {
        posted.push(message)
      }
    }
    const fakePort = new FakeParentPort()

    vi.resetModules()
    try {
      process.argv = [
        process.argv[0] ?? 'node',
        process.argv[1] ?? 'index.ts',
        ':memory:',
        migrationsFolder,
        '0',
        exactDir,
      ]
      Reflect.set(process, 'parentPort', fakePort)

      const { Conversation } = await import('../conversation/conversation')
      const { SessionWorkspace: FreshSessionWorkspace } = await import('./session-workspace')

      const reconcileCalls: string[] = []
      let shouldThrowReconcile = false
      const reconcileSpy = vi
        .spyOn(Conversation.prototype, 'reconcileSessionSettingsChanged')
        .mockImplementation(async (sessionId: string) => {
          reconcileCalls.push(sessionId)
          if (shouldThrowReconcile) {
            throw new Error('Simulated executor teardown failure')
          }
        })
      const saveSpy = vi.spyOn(FreshSessionWorkspace.prototype, 'saveSettings')

      await import('../index')
      await vi.waitFor(() => {
        expect(posted.some((m) => m.type === 'runtime.ready.event')).toBe(true)
      })

      const dummySettings: SettingsModel = {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInAdvisorRole('agy')],
      }
      const dummySessionSettings: SessionSettings = {
        lead: { agentId: 'claude', model: null, effort: null },
        roles: [defaultBuiltInSessionAdvisorRole('agy')],
      }
      const targetSessionId = randomUUID()

      // Case A: saveSettings returns UNCERTAIN -> still reconciles AND responds!
      saveSpy.mockResolvedValueOnce({
        ok: false,
        error: { code: 'UNCERTAIN', message: 'Committed but catalog projection exceeded cap.' },
      })
      const uncertainReqId = randomUUID()
      fakePort.emit('message', {
        data: {
          type: 'session-settings.save.request',
          requestId: uncertainReqId,
          input: { sessionId: targetSessionId, settings: dummySettings },
        },
      })
      await vi.waitFor(() => {
        expect(
          posted.find(
            (m) => m.type === 'session-settings.save.response' && m.requestId === uncertainReqId,
          ),
        ).toMatchObject({
          result: { ok: false, error: { code: 'UNCERTAIN' } },
        })
      })
      expect(reconcileCalls).toEqual([targetSessionId])

      // Case B: saveSettings returns ok: true, then reconcileSessionSettingsChanged rejects -> converts response to typed UNCERTAIN!
      shouldThrowReconcile = true
      const nowIso = new Date().toISOString()
      saveSpy.mockResolvedValueOnce({
        ok: true,
        value: {
          catalogChange: {
            kind: 'change' as const,
            revision: 2,
            session: {
              id: targetSessionId,
              projectId: randomUUID(),
              title: 'Saved Session',
              titleSource: 'placeholder',
              status: 'idle',
              activity: { state: 'idle' },
              hasUnread: false,
              settingsRevision: 2,
              settings: dummySessionSettings,
              createdAt: nowIso,
              updatedAt: nowIso,
            },
          },
          modelCatalogs: {
            claude: { agentId: 'claude', status: 'unavailable', models: [], checkedAt: nowIso },
            codex: { agentId: 'codex', status: 'unavailable', models: [], checkedAt: nowIso },
            agy: { agentId: 'agy', status: 'unavailable', models: [], checkedAt: nowIso },
          },
        },
      })
      const throwReqId = randomUUID()
      fakePort.emit('message', {
        data: {
          type: 'session-settings.save.request',
          requestId: throwReqId,
          input: { sessionId: targetSessionId, settings: dummySettings },
        },
      })
      await vi.waitFor(() => {
        expect(
          posted.find(
            (m) => m.type === 'session-settings.save.response' && m.requestId === throwReqId,
          ),
        ).toMatchObject({
          result: {
            ok: false,
            error: {
              code: 'UNCERTAIN',
              message: expect.stringContaining('Full access'),
            },
          },
        })
      })
      expect(reconcileCalls).toEqual([targetSessionId, targetSessionId])

      reconcileSpy.mockRestore()
      saveSpy.mockRestore()

      // Case C: stale permission expectedRevision responds synchronously before emit returns without reconciling,
      // while a successful permission save waits for deferred reconciliation before responding.
      const permReconcileCalls: string[] = []
      let resolvePermReconcile: (() => void) | undefined
      const permReconcileSpy = vi
        .spyOn(Conversation.prototype, 'reconcileSessionSettingsChanged')
        .mockImplementation(async (sessionId: string) => {
          permReconcileCalls.push(sessionId)
          await new Promise<void>((done) => {
            resolvePermReconcile = done
          })
        })
      const permSaveSpy = vi.spyOn(FreshSessionWorkspace.prototype, 'savePermission')

      permSaveSpy.mockReturnValueOnce({
        ok: false,
        error: { code: 'CONFLICT', message: 'Stale revision.' },
      })
      const conflictPermReqId = randomUUID()
      fakePort.emit('message', {
        data: {
          type: 'session-permission.save.request',
          requestId: conflictPermReqId,
          input: {
            sessionId: targetSessionId,
            agentId: 'claude',
            mode: 'full',
            expectedRevision: 1,
            confirmedFullAccess: true,
          },
        },
      })
      const syncConflictReplies = posted.filter(
        (m) => m.type === 'session-catalog.response' && m.requestId === conflictPermReqId,
      )
      expect(syncConflictReplies).toHaveLength(1)
      expect(syncConflictReplies[0]).toMatchObject({
        result: { ok: false, error: { code: 'CONFLICT' } },
      })
      expect(permReconcileCalls).toEqual([])

      permSaveSpy.mockReturnValueOnce({
        ok: true,
        value: {
          kind: 'change' as const,
          revision: 3,
          session: {
            id: targetSessionId,
            projectId: randomUUID(),
            title: 'Saved Session',
            titleSource: 'placeholder',
            status: 'idle',
            activity: { state: 'idle' },
            hasUnread: false,
            settingsRevision: 3,
            settings: dummySessionSettings,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        },
      })
      const okPermReqId = randomUUID()
      fakePort.emit('message', {
        data: {
          type: 'session-permission.save.request',
          requestId: okPermReqId,
          input: {
            sessionId: targetSessionId,
            agentId: 'claude',
            mode: 'full',
            expectedRevision: 2,
            confirmedFullAccess: true,
          },
        },
      })
      expect(
        posted.find((m) => m.type === 'session-catalog.response' && m.requestId === okPermReqId),
      ).toBeUndefined()
      expect(permReconcileCalls).toEqual([targetSessionId])
      resolvePermReconcile?.()
      await vi.waitFor(() => {
        expect(
          posted.find((m) => m.type === 'session-catalog.response' && m.requestId === okPermReqId),
        ).toMatchObject({
          result: { ok: true },
        })
      })
      permReconcileSpy.mockRestore()
      permSaveSpy.mockRestore()

      // Case D: terminal dispose rejection + retryable conversation unconfirmed_process converges
      // before closing SQLite once, then still returns INTERNAL.
      const { TerminalManager } = await import('../terminal/terminal-manager')
      const { PactDatabase: FreshPactDatabase } = await import('@pact/persistence')
      const closeSpy = vi.spyOn(FreshPactDatabase.prototype, 'close')
      const termDisposeSpy = vi
        .spyOn(TerminalManager.prototype, 'dispose')
        .mockRejectedValueOnce(new Error('terminal dispose failed'))
      let convAttempts = 0
      const closedDuringConvDispose: number[] = []
      const convDisposeSpy = vi
        .spyOn(Conversation.prototype, 'dispose')
        .mockImplementation(async () => {
          convAttempts += 1
          closedDuringConvDispose.push(closeSpy.mock.calls.length)
          if (convAttempts === 1) {
            throw Object.assign(new Error('child still exiting'), {
              code: 'unconfirmed_process',
              retryable: true,
            })
          }
        })

      const shutdownReqId = randomUUID()
      fakePort.emit('message', {
        data: {
          type: 'runtime.shutdown.request',
          requestId: shutdownReqId,
          flushDeadlineAt: Date.now() + 1_000,
        },
      })
      await vi.waitFor(() => {
        expect(
          posted.find(
            (m) => m.type === 'runtime.shutdown.response' && m.requestId === shutdownReqId,
          ),
        ).toMatchObject({
          result: { ok: false, error: { code: 'INTERNAL' } },
        })
      })
      expect(termDisposeSpy).toHaveBeenCalledTimes(1)
      expect(convAttempts).toBe(2)
      expect(closedDuringConvDispose).toEqual([0, 0])
      expect(closeSpy).toHaveBeenCalledTimes(1)
      convDisposeSpy.mockRestore()
      termDisposeSpy.mockRestore()
      closeSpy.mockRestore()
    } finally {
      process.argv = prevArgv
      Reflect.set(process, 'parentPort', prevParentPort)
      vi.resetModules()
    }
  })

  it('projects live background work onto SessionWorkspace reads and catalog mutations without overriding attention or archived states', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pact-session-bg-activity-'))
    tempDirs.push(dir)
    const db = await PactDatabase.open({ filePath: join(dir, 'pact.sqlite'), migrationsFolder })
    try {
      const projectId = randomUUID()
      const sessionId = randomUUID()
      const now = '2026-12-14T00:00:00.000Z'
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Bg Demo',
        directoryPath: dir,
        kind: 'directory',
        createdAt: now,
      })
      db.sessionRepository.create(
        { id: sessionId, projectId, title: 'Bg Session', createdAt: now },
        {
          lead: { agentId: 'claude', model: null, effort: null },
          roles: [defaultBuiltInAdvisorRole('codex')],
        },
      )

      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- SessionWorkspace read/mutation test does not call DefaultSessionSettings.
      const defaultSettings = {} as DefaultSessionSettings
      let liveBgAgent: 'claude' | undefined = 'claude'
      const workspace = new SessionWorkspace(
        db.projectCatalogRepository,
        db.sessionRepository,
        defaultSettings,
        undefined,
        undefined,
        undefined,
        undefined,
        (id) => (id === sessionId ? liveBgAgent : undefined),
      )

      const loaded = workspace.load({ projectId })
      expect(loaded.ok && loaded.value.sessions[0]?.activity).toEqual({
        state: 'agent_working',
        agentId: 'claude',
      })
      const markedRead = workspace.markRead({ sessionId, throughSequence: 1 })
      expect(markedRead.ok && markedRead.value.session.activity).toEqual({
        state: 'agent_working',
        agentId: 'claude',
      })
      const renamed = workspace.rename({ sessionId, title: 'Bg Session Renamed' })
      expect(renamed.ok && renamed.value.session.activity).toEqual({
        state: 'agent_working',
        agentId: 'claude',
      })

      // Group mutations and catalog push events (including resolvedSideChat & group-mutation) preserve live background working state.
      const createdGroup = workspace.createGroup({
        projectId,
        groupId: randomUUID(),
        name: 'Background Group',
        color: 'blue',
        expectedRevision: 0,
        sessionId,
      })
      expect(createdGroup.ok).toBe(true)
      if (!createdGroup.ok) throw new Error(createdGroup.error.message)
      expect(createdGroup.value.session?.activity).toEqual({
        state: 'agent_working',
        agentId: 'claude',
      })

      const sideChat = db.conversationRepository.createSideChat({
        operationId: randomUUID(),
        parentSessionId: sessionId,
        origin: 'btw',
      }).sideChat
      const resolved = workspace.resolveNativeSession(sideChat.id)
      expect(resolved.ok).toBe(true)
      if (!resolved.ok) throw new Error(resolved.error.message)
      expect(resolved.value.session.activity).toEqual({
        state: 'agent_working',
        agentId: 'claude',
      })
      expect(resolved.value.resolvedSideChat?.activity).toEqual({ state: 'idle' })

      const sideChatRecord = db.sessionRepository.find(sideChat.id)!
      const pushWithSideChat = decorateSessionCatalogPushEvent(
        {
          kind: 'session-change',
          change: {
            kind: 'change',
            revision: 1,
            session: db.sessionRepository.find(sessionId)!,
            resolvedSideChat: sideChatRecord,
          },
        },
        (id) => (id === sessionId || id === sideChat.id ? 'claude' : undefined),
      )
      expect(pushWithSideChat.change.session.activity).toEqual({
        state: 'agent_working',
        agentId: 'claude',
      })
      expect(pushWithSideChat.change.resolvedSideChat?.activity).toEqual({
        state: 'agent_working',
        agentId: 'claude',
      })
      const pushGroupMutation = decorateSessionCatalogPushEvent(
        {
          kind: 'group-mutation',
          mutation: {
            kind: 'session_group_set',
            revision: 2,
            session: db.sessionRepository.find(sessionId)!,
          },
        },
        (id) => (id === sessionId ? 'claude' : undefined),
      )
      expect(pushGroupMutation.mutation.session?.activity).toEqual({
        state: 'agent_working',
        agentId: 'claude',
      })

      liveBgAgent = undefined
      const afterSettle = workspace.markRead({ sessionId, throughSequence: 1 })
      expect(afterSettle.ok && afterSettle.value.session.activity.state).toBe('idle')

      // Never clobbers waiting_for_user or archived sessions.
      expect(
        applyLiveBackgroundSessionActivity(
          { status: 'idle', activity: { state: 'waiting_for_user', agentId: 'claude' } },
          'claude',
        ).activity,
      ).toEqual({ state: 'waiting_for_user', agentId: 'claude' })
      expect(
        applyLiveBackgroundSessionActivity(
          { status: 'archived', activity: { state: 'idle' } },
          'claude',
        ).activity,
      ).toEqual({ state: 'idle' })
    } finally {
      db.close()
    }
  })
})
