import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  MAX_PINNED_SESSIONS_PER_PROJECT,
  utilityResponseSchema,
  type AgentModelCatalog,
  type DefaultSessionSettings as SettingsModel,
  type RuntimeAgentId,
  type RuntimePreparation as RuntimePreparationSnapshot,
  type UtilityResponse,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'

import { DefaultSessionSettings } from '../default-session-settings/default-session-settings'
import {
  dispatchUtilityRpcRequest,
  type DispatchedUtilityRequest,
  type UtilityRpcDispatcherContext,
} from '../rpc-dispatcher'
import { SessionWorkspace } from './session-workspace'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

function makeCatalog(agentId: RuntimeAgentId, models: string[]): AgentModelCatalog {
  return {
    agentId,
    status: 'available',
    models: models.map((id) => ({
      id,
      displayName: id,
      supportedEfforts: ['medium', 'high'],
      defaultEffort: 'medium',
    })),
    checkedAt: '2026-12-08T01:00:00.000Z',
  }
}

function makeSettings(overrides: Partial<SettingsModel> = {}): SettingsModel {
  return {
    lead: {
      agentId: 'claude',
      model: 'claude-sonnet-4-5',
      effort: 'medium',
      speed: 'native',
      capability: 'write',
    },
    roles: [defaultBuiltInAdvisorRole('codex', { model: 'gpt-6.2-astra', effort: 'high' })],
    permissionMode: 'ask',
    ...overrides,
  }
}

async function createUtilityHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'pact-m5-utility-'))
  tempDirs.push(dir)
  const db = await PactDatabase.open({
    filePath: join(dir, 'pact.sqlite'),
    migrationsFolder,
  })
  const projectAId = randomUUID()
  const projectBId = randomUUID()
  const now = '2026-12-08T01:00:00.000Z'
  db.projectCatalogRepository.add({
    id: projectAId,
    name: 'Pact',
    directoryPath: join(dir, 'pact'),
    kind: 'directory',
    createdAt: now,
  })
  db.projectCatalogRepository.add({
    id: projectBId,
    name: 'WebApp',
    directoryPath: join(dir, 'webapp'),
    kind: 'directory',
    createdAt: now,
  })

  const probedAgentsHistory: Array<readonly RuntimeAgentId[] | undefined> = []
  const readySnapshot: RuntimePreparationSnapshot = {
    firstUse: false,
    agents: [
      { agentId: 'claude', state: 'ready', executablePath: '/bin/claude', checkedAt: now },
      { agentId: 'codex', state: 'ready', executablePath: '/bin/codex', checkedAt: now },
      { agentId: 'agy', state: 'ready', executablePath: '/bin/agy', checkedAt: now },
    ],
  }
  const fakeRuntime: Pick<
    RuntimePreparation,
    'prepareEnvironment' | 'catalogIdentity' | 'inspectReadiness'
  > = {
    prepareEnvironment: async () => undefined,
    catalogIdentity: (workingDirectory, agentsKey) => `${workingDirectory}::${agentsKey}`,
    inspectReadiness: async (_signal, requestedAgents) => {
      probedAgentsHistory.push(requestedAgents ? [...requestedAgents] : undefined)
      return { ok: true, value: readySnapshot }
    },
  }
  const defaultSettings = new DefaultSessionSettings(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled RuntimePreparation test double.
    fakeRuntime as RuntimePreparation,
    db.defaultSessionSettingsRepository,
  )
  // Stub native CLI probes so DefaultSessionSettings exercises its real caching, rebinding, validation, and repo logic.
  Reflect.set(
    defaultSettings,
    'inspectClaudeModels',
    vi.fn(async () => makeCatalog('claude', ['claude-sonnet-4-5', 'claude-opus-4-6'])),
  )
  Reflect.set(
    defaultSettings,
    'inspectCodexModels',
    vi.fn(async () => makeCatalog('codex', ['gpt-6.2-astra', 'gpt-6.2-sol'])),
  )
  Reflect.set(
    defaultSettings,
    'inspectAgyModels',
    vi.fn(async () => makeCatalog('agy', ['gemini-4-neon'])),
  )

  const workspace = new SessionWorkspace(
    db.projectCatalogRepository,
    db.sessionRepository,
    defaultSettings,
  )

  return { db, defaultSettings, workspace, projectAId, projectBId, probedAgentsHistory }
}

describe('M5-1 Utility: SessionWorkspace + DefaultSessionSettings + rpc-dispatcher', () => {
  it('resolves Project -> App defaults in prepareCreation, auto-probes project-configured agents, and invalidates cache on save/reset', async () => {
    const { db, defaultSettings, workspace, projectAId, projectBId, probedAgentsHistory } =
      await createUtilityHarness()
    try {
      const appDefaults = makeSettings({
        lead: {
          agentId: 'claude',
          model: 'claude-sonnet-4-5',
          effort: 'medium',
          speed: 'native',
          capability: 'write',
        },
        roles: [defaultBuiltInAdvisorRole('claude', { model: 'claude-opus-4-6', effort: 'high' })],
        permissionMode: 'ask',
      })
      db.defaultSessionSettingsRepository.save(appDefaults)

      // Inheriting project prepares with App defaults and defaultsSource: 'app'.
      const prepInherit = await workspace.prepareCreation(projectAId)
      expect(prepInherit.ok).toBe(true)
      if (!prepInherit.ok) throw new Error(prepInherit.error.message)
      expect(prepInherit.value.defaultsSource).toBe('app')
      expect(prepInherit.value.current?.settings.lead.agentId).toBe('claude')
      expect(probedAgentsHistory.at(-1)).toEqual(['claude'])

      // Loading project defaults editor reports mode: 'inherit' and includes appDefaults.
      const editorInherit = await workspace.loadProjectDefaults({ projectId: projectAId })
      expect(editorInherit.ok).toBe(true)
      if (!editorInherit.ok) throw new Error(editorInherit.error.message)
      expect(editorInherit.value.mode).toBe('inherit')
      expect(editorInherit.value.projectOverride).toBeUndefined()
      expect(editorInherit.value.appDefaults?.settings.lead.agentId).toBe('claude')

      // Saving project override with full permission without confirmation fails VALIDATION.
      const customProjectSettings = makeSettings({
        lead: {
          agentId: 'codex',
          model: 'gpt-6.2-astra',
          effort: 'high',
          speed: 'native',
          capability: 'write',
        },
        roles: [defaultBuiltInAdvisorRole('agy', { model: 'gemini-4-neon', effort: 'medium' })],
        permissionMode: 'full',
      })
      const rejectedFull = await workspace.saveProjectDefaults({
        projectId: projectAId,
        settings: customProjectSettings,
      })
      expect(rejectedFull).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })

      // Saving with confirmedFullAccess: true succeeds and isolates Project A from Project B.
      const saved = await workspace.saveProjectDefaults({
        projectId: projectAId,
        settings: customProjectSettings,
        confirmedFullAccess: true,
      })
      expect(saved.ok).toBe(true)
      if (!saved.ok) throw new Error(saved.error.message)
      expect(saved.value.mode).toBe('custom')
      expect(saved.value.projectOverride?.settings.lead.agentId).toBe('codex')
      expect(saved.value.projectOverride?.settings.permissionMode).toBe('full')

      // prepareCreation for Project A now returns defaultsSource: 'project' and auto-probes codex + agy!
      const prepCustom = await workspace.prepareCreation(projectAId)
      expect(prepCustom.ok).toBe(true)
      if (!prepCustom.ok) throw new Error(prepCustom.error.message)
      expect(prepCustom.value.defaultsSource).toBe('project')
      expect(prepCustom.value.current?.settings.lead.agentId).toBe('codex')
      expect(prepCustom.value.modelCatalogs.codex.status).toBe('available')
      expect(prepCustom.value.modelCatalogs.agy.status).toBe('available')
      expect(probedAgentsHistory.at(-1)).toEqual(['codex', 'agy'])

      // Project B still resolves from App defaults.
      const prepB = await workspace.prepareCreation(projectBId)
      expect(prepB.ok).toBe(true)
      if (!prepB.ok) throw new Error(prepB.error.message)
      expect(prepB.value.defaultsSource).toBe('app')
      expect(prepB.value.current?.settings.lead.agentId).toBe('claude')

      // Creating a session in Project A using Project A's confirmed 'full' defaults succeeds without re-confirmation.
      const createdFull = await workspace.create({
        projectId: projectAId,
        sessionId: randomUUID(),
        settings: prepCustom.value.current!.settings,
      })
      expect(createdFull.ok).toBe(true)
      if (!createdFull.ok) throw new Error(createdFull.error.message)
      expect(createdFull.value.session.settings.lead.permissionMode).toBe('full')

      // Resetting Project A defaults switches prepareCreation right back to App defaults.
      const reset = workspace.resetProjectDefaults({ projectId: projectAId })
      expect(reset.ok).toBe(true)
      if (!reset.ok) throw new Error(reset.error.message)
      expect(reset.value.mode).toBe('inherit')

      const prepAfterReset = await workspace.prepareCreation(projectAId)
      expect(prepAfterReset.ok).toBe(true)
      if (!prepAfterReset.ok) throw new Error(prepAfterReset.error.message)
      expect(prepAfterReset.value.defaultsSource).toBe('app')
      expect(prepAfterReset.value.current?.settings.lead.agentId).toBe('claude')

      // Creating a session with saveAsProjectDefaults: true persists the override atomically
      // and rejects unconfirmed full access even if App defaults was full.
      db.defaultSessionSettingsRepository.save(makeSettings({ permissionMode: 'full' }), {
        confirmedFullAccess: true,
      })
      const unconfirmedSaveAsDefaults = await workspace.create({
        projectId: projectBId,
        sessionId: randomUUID(),
        settings: makeSettings({ permissionMode: 'full' }),
        saveAsProjectDefaults: true,
      })
      expect(unconfirmedSaveAsDefaults).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION' },
      })

      const confirmedSaveAsDefaults = await workspace.create({
        projectId: projectBId,
        sessionId: randomUUID(),
        settings: makeSettings({
          lead: {
            agentId: 'codex',
            model: 'gpt-6.2-sol',
            effort: 'medium',
            speed: 'native',
            capability: 'write',
          },
          permissionMode: 'auto',
        }),
        saveAsProjectDefaults: true,
      })
      expect(confirmedSaveAsDefaults.ok).toBe(true)
      const prepBAfterSave = await workspace.prepareCreation(projectBId)
      expect(prepBAfterSave.ok).toBe(true)
      if (!prepBAfterSave.ok) throw new Error(prepBAfterSave.error.message)
      expect(prepBAfterSave.value.defaultsSource).toBe('project')
      expect(prepBAfterSave.value.current?.settings.lead.model).toBe('gpt-6.2-sol')
      expect(prepBAfterSave.value.current?.settings.permissionMode).toBe('auto')

      // F1 guard via Utility: App default is 'full', projectA is 'inherit'; create with
      // saveAsProjectDefaults: true and omitted permissionMode must NOT inherit App's 'full'.
      const omitPermSettings: SettingsModel = {
        lead: {
          agentId: 'claude',
          model: 'claude-sonnet-4-5',
          effort: 'medium',
          speed: 'native',
          capability: 'write',
        },
        roles: [defaultBuiltInAdvisorRole('codex', { model: 'gpt-6.2-astra', effort: 'high' })],
      }
      const createdOmitPerm = await workspace.create({
        projectId: projectAId,
        sessionId: randomUUID(),
        settings: omitPermSettings,
        saveAsProjectDefaults: true,
      })
      expect(createdOmitPerm.ok).toBe(true)
      if (!createdOmitPerm.ok) throw new Error(createdOmitPerm.error.message)
      expect(createdOmitPerm.value.session.settings.lead.permissionMode).toBe('ask')
      expect(
        db.defaultSessionSettingsRepository.readProjectOverride(projectAId)?.settings
          .permissionMode,
      ).toBeUndefined()
    } finally {
      await defaultSettings.dispose()
      db.close()
    }
  })

  it('dispatches session-pin and project-session-defaults RPC requests and returns localized pin limit error', async () => {
    const { db, defaultSettings, workspace, projectAId } = await createUtilityHarness()
    try {
      db.defaultSessionSettingsRepository.save(makeSettings())
      const sessionIds: string[] = []
      for (let i = 0; i < MAX_PINNED_SESSIONS_PER_PROJECT + 1; i++) {
        sessionIds.push(
          db.sessionRepository.create(
            {
              id: randomUUID(),
              projectId: projectAId,
              title: `S${i + 1}`,
              createdAt: `2026-12-08T02:${String(i).padStart(2, '0')}:00.000Z`,
            },
            makeSettings(),
          ).session.id,
        )
      }

      const responses: UtilityResponse[] = []
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Minimal dispatcher context exercising sessionWorkspace routes.
      const ctx = {
        sessionWorkspace: workspace,
        defaultSessionSettings: defaultSettings,
        postResponse: (msg: UtilityResponse) => {
          responses.push(utilityResponseSchema.parse(msg))
        },
        runRequest: (work: () => Promise<void>) => {
          void work()
        },
        isClosing: () => false,
      } as unknown as UtilityRpcDispatcherContext

      const send = (request: DispatchedUtilityRequest): void => {
        dispatchUtilityRpcRequest(request, ctx)
      }

      for (let i = 0; i < MAX_PINNED_SESSIONS_PER_PROJECT; i++) {
        send({
          type: 'session-pin.set.request',
          requestId: randomUUID(),
          input: { sessionId: sessionIds[i]!, pinned: true },
        })
      }
      expect(responses).toHaveLength(MAX_PINNED_SESSIONS_PER_PROJECT)
      for (const reply of responses) {
        expect(reply).toMatchObject({
          type: 'session-catalog.response',
          result: {
            ok: true,
            value: {
              kind: 'change',
              session: { pinnedAt: expect.any(String) },
            },
          },
        })
      }

      // 13th pin returns VALIDATION with nav.pin_limit_reached messageKey.
      const overLimitReqId = randomUUID()
      send({
        type: 'session-pin.set.request',
        requestId: overLimitReqId,
        input: { sessionId: sessionIds[MAX_PINNED_SESSIONS_PER_PROJECT]!, pinned: true },
      })
      const overLimitReply = responses.find((r) => r.requestId === overLimitReqId)
      expect(overLimitReply).toMatchObject({
        type: 'session-catalog.response',
        result: {
          ok: false,
          error: {
            code: 'VALIDATION',
            messageKey: 'nav.pin_limit_reached',
            messageParams: { max: MAX_PINNED_SESSIONS_PER_PROJECT },
          },
        },
      })

      // Project defaults get / save / reset through rpc-dispatcher.
      const getReqId = randomUUID()
      send({
        type: 'project-session-defaults.get.request',
        requestId: getReqId,
        input: { projectId: projectAId },
      })
      await vi.waitFor(() => {
        expect(responses.some((r) => r.requestId === getReqId)).toBe(true)
      })
      const getReply = responses.find((r) => r.requestId === getReqId)
      expect(getReply).toMatchObject({
        type: 'project-session-defaults.get.response',
        result: { ok: true, value: { mode: 'inherit' } },
      })

      const saveReqId = randomUUID()
      send({
        type: 'project-session-defaults.save.request',
        requestId: saveReqId,
        input: {
          projectId: projectAId,
          settings: makeSettings({ permissionMode: 'auto' }),
        },
      })
      await vi.waitFor(() => {
        expect(responses.some((r) => r.requestId === saveReqId)).toBe(true)
      })
      const saveReply = responses.find((r) => r.requestId === saveReqId)
      expect(saveReply).toMatchObject({
        type: 'project-session-defaults.state.response',
        result: {
          ok: true,
          value: {
            mode: 'custom',
            projectOverride: { settings: { permissionMode: 'auto' } },
          },
        },
      })

      const resetReqId = randomUUID()
      send({
        type: 'project-session-defaults.reset.request',
        requestId: resetReqId,
        input: { projectId: projectAId },
      })
      const resetReply = responses.find((r) => r.requestId === resetReqId)
      expect(resetReply).toMatchObject({
        type: 'project-session-defaults.state.response',
        result: { ok: true, value: { mode: 'inherit' } },
      })
    } finally {
      await defaultSettings.dispose()
      db.close()
    }
  })
})
