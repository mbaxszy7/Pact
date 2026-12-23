import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  type AgentModelCatalog,
  type DefaultSessionSettings as SettingsModel,
  type RuntimeAgentId,
  type RuntimePreparation as RuntimePreparationSnapshot,
} from '@pact/contracts'
import { PactDatabase } from '@pact/persistence'

import type { RuntimePreparation } from '../runtime-preparation/runtime-preparation'

import { DefaultSessionSettings } from '../default-session-settings/default-session-settings'
import { SessionWorkspace } from './session-workspace'

const migrationsFolder = resolve(import.meta.dirname, '../../../../../packages/persistence/drizzle')
const tempDirs: string[] = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function readExpiry(entry: unknown): number | undefined {
  return typeof entry === 'object' &&
    entry !== null &&
    'expiresAtMs' in entry &&
    typeof entry.expiresAtMs === 'number'
    ? entry.expiresAtMs
    : undefined
}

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

async function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'pact-fast-session-create-'))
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
    name: 'Alpha',
    directoryPath: join(dir, 'alpha'),
    kind: 'directory',
    createdAt: now,
  })
  db.projectCatalogRepository.add({
    id: projectBId,
    name: 'Beta',
    directoryPath: join(dir, 'beta'),
    kind: 'directory',
    createdAt: now,
  })

  let identityEpoch = 1
  const disabledAgents = new Set<RuntimeAgentId>()
  const readinessOverrides = new Map<RuntimeAgentId, RuntimePreparationSnapshot['agents'][number]>()
  let readinessHook:
    | ((requestedAgents?: readonly RuntimeAgentId[], signal?: AbortSignal) => Promise<void> | void)
    | null = null
  let readinessResultOverride:
    | (() => Promise<Awaited<ReturnType<RuntimePreparation['inspectReadiness']>>>)
    | null = null
  let prepareEnvironmentHook: (() => Promise<void> | void) | null = null
  const readinessCalls: Array<readonly RuntimeAgentId[] | undefined> = []

  const buildSnapshot = (): RuntimePreparationSnapshot => ({
    firstUse: false,
    agents: (['claude', 'codex', 'agy'] as const).map((agentId) => {
      const override = readinessOverrides.get(agentId)
      if (override) return override
      const enabled = !disabledAgents.has(agentId)
      return {
        agentId,
        enabled,
        state: enabled ? ('ready' as const) : ('missing' as const),
        executablePath: enabled ? `/bin/${agentId}` : undefined,
        checkedAt: now,
      }
    }),
  })

  const fakeRuntime: Pick<
    RuntimePreparation,
    'prepareEnvironment' | 'catalogIdentity' | 'inspectReadiness' | 'findDisabledAgent'
  > = {
    prepareEnvironment: async () => {
      await prepareEnvironmentHook?.()
    },
    catalogIdentity: (workingDirectory, agentsKey) =>
      `${identityEpoch}::${workingDirectory}::${agentsKey}`,
    findDisabledAgent: (agentIds) => agentIds.find((agentId) => disabledAgents.has(agentId)),
    inspectReadiness: async (signal, requestedAgents) => {
      readinessCalls.push(requestedAgents ? [...requestedAgents] : undefined)
      await readinessHook?.(requestedAgents, signal)
      if (readinessResultOverride) return readinessResultOverride()
      return { ok: true, value: buildSnapshot() }
    },
  }

  const defaultSettings = new DefaultSessionSettings(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Controlled RuntimePreparation test double.
    fakeRuntime as RuntimePreparation,
    db.defaultSessionSettingsRepository,
  )

  const inspectClaudeModels = vi.fn<() => Promise<AgentModelCatalog>>(async () =>
    makeCatalog('claude', ['claude-sonnet-4-5', 'claude-opus-4-6']),
  )
  const inspectCodexModels = vi.fn<() => Promise<AgentModelCatalog>>(async () =>
    makeCatalog('codex', ['gpt-6.2-astra', 'gpt-6.2-sol']),
  )
  const inspectAgyModels = vi.fn<() => Promise<AgentModelCatalog>>(async () =>
    makeCatalog('agy', ['gemini-4-neon']),
  )

  Reflect.set(defaultSettings, 'inspectClaudeModels', inspectClaudeModels)
  Reflect.set(defaultSettings, 'inspectCodexModels', inspectCodexModels)
  Reflect.set(defaultSettings, 'inspectAgyModels', inspectAgyModels)

  const workspace = new SessionWorkspace(
    db.projectCatalogRepository,
    db.sessionRepository,
    defaultSettings,
  )

  return {
    db,
    defaultSettings,
    workspace,
    projectAId,
    projectBId,
    disabledAgents,
    readinessOverrides,
    readinessCalls,
    setReadinessHook: (
      hook:
        | ((
            requestedAgents?: readonly RuntimeAgentId[],
            signal?: AbortSignal,
          ) => Promise<void> | void)
        | null,
    ) => {
      readinessHook = hook
    },
    setReadinessResultOverride: (
      override: (() => Promise<Awaited<ReturnType<RuntimePreparation['inspectReadiness']>>>) | null,
    ) => {
      readinessResultOverride = override
    },
    setPrepareEnvironmentHook: (hook: (() => Promise<void> | void) | null) => {
      prepareEnvironmentHook = hook
    },
    bumpIdentityEpoch: () => {
      identityEpoch += 1
    },
    inspectClaudeModels,
    inspectCodexModels,
    inspectAgyModels,
  }
}

describe('Module 1 Backend: Quick-Create & Form Covering-Cache (R01, R03, R11)', () => {
  it('R01/R11: quick-create skips all CLI model catalog probes, checks Lead readiness only, allows offline non-Lead roles, and persists exact project defaults (including confirmed full)', async () => {
    const h = await createHarness()
    try {
      const customDefaults = makeSettings({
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
      const saved = await h.workspace.saveProjectDefaults({
        projectId: h.projectAId,
        settings: customDefaults,
        confirmedFullAccess: true,
      })
      expect(saved.ok).toBe(true)

      // Clear probe counters after saving project defaults.
      h.inspectClaudeModels.mockClear()
      h.inspectCodexModels.mockClear()
      h.inspectAgyModels.mockClear()
      h.readinessCalls.length = 0

      // Mark non-Lead role 'agy' as offline/unauthenticated — quick-create must still succeed.
      h.readinessOverrides.set('agy', {
        agentId: 'agy',
        enabled: true,
        state: 'authentication_required',
        checkedAt: '2026-12-08T01:00:00.000Z',
      })

      const group = h.workspace.createGroup({
        projectId: h.projectAId,
        groupId: randomUUID(),
        name: 'UI Polish',
        color: 'cyan',
        expectedRevision: 0,
      })
      expect(group.ok).toBe(true)
      if (!group.ok) throw new Error(group.error.message)

      const sessionId = randomUUID()
      const created = await h.workspace.create({
        projectId: h.projectAId,
        sessionId,
        useProjectDefaults: true,
        groupId: group.value.group!.id,
        expectedGroupRevision: group.value.revision,
      })
      expect(created.ok).toBe(true)
      if (!created.ok) throw new Error(created.error.message)

      // Zero CLI model catalog probes were run!
      expect(h.inspectClaudeModels).not.toHaveBeenCalled()
      expect(h.inspectCodexModels).not.toHaveBeenCalled()
      expect(h.inspectAgyModels).not.toHaveBeenCalled()
      // Only Lead readiness was inspected!
      expect(h.readinessCalls).toEqual([['codex']])

      // Persisted Revision 1 matches custom project defaults & group membership.
      expect(created.value.session.id).toBe(sessionId)
      expect(created.value.session.groupId).toBe(group.value.group!.id)
      expect(created.value.session.settingsRevision).toBe(1)
      expect(created.value.session.settings.lead.agentId).toBe('codex')
      expect(created.value.session.settings.lead.model).toBe('gpt-6.2-astra')
      expect(created.value.session.settings.lead.effort).toBe('high')
      expect(created.value.session.settings.lead.permissionMode).toBe('full')
      expect(created.value.session.settings.roles[0]?.agentId).toBe('agy')

      // Stale group revision still returns CONFLICT.
      const staleGroup = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
        groupId: group.value.group!.id,
        expectedGroupRevision: 0,
      })
      expect(staleGroup).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })

      // Inheriting project (no custom defaults) returns CONFLICT on quick-create.
      const inheritReject = await h.workspace.create({
        projectId: h.projectBId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(inheritReject).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })
    } finally {
      await h.defaultSettings.dispose()
      h.db.close()
    }
  })

  it('R01: rejects disabled Lead/Role upfront and catches concurrent defaults reset/mutation, Full revocation, Role disable, and Project archive during readiness', async () => {
    const h = await createHarness()
    try {
      const customDefaults = makeSettings({ permissionMode: 'full' })
      expect(
        (
          await h.workspace.saveProjectDefaults({
            projectId: h.projectAId,
            settings: customDefaults,
            confirmedFullAccess: true,
          })
        ).ok,
      ).toBe(true)

      // 1. Disabled Role upfront -> VALIDATION without probing readiness.
      h.disabledAgents.add('codex')
      h.readinessCalls.length = 0
      const roleDisabled = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(roleDisabled).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      expect(h.readinessCalls).toHaveLength(0)
      h.disabledAgents.delete('codex')

      // 2. Lead not ready or ready-without-executablePath -> error.
      h.readinessOverrides.set('claude', {
        agentId: 'claude',
        enabled: true,
        state: 'authentication_required',
        checkedAt: '2026-12-08T01:00:00.000Z',
      })
      const leadUnready = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(leadUnready.ok).toBe(false)

      h.readinessOverrides.set('claude', {
        agentId: 'claude',
        enabled: true,
        state: 'ready',
        checkedAt: '2026-12-08T01:00:00.000Z',
      })
      const leadNoExecutable = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(leadNoExecutable.ok).toBe(false)
      h.readinessOverrides.delete('claude')

      // 3. Role disabled DURING async readiness wait -> VALIDATION.
      h.setReadinessHook(() => {
        h.disabledAgents.add('codex')
      })
      const disabledMidFlight = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(disabledMidFlight).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      h.disabledAgents.delete('codex')

      // 4. Full permission revoked (defaults mutated from full -> ask) DURING readiness -> CONFLICT.
      h.setReadinessHook(() => {
        h.db.defaultSessionSettingsRepository.saveProjectOverride(
          h.projectAId,
          makeSettings({ permissionMode: 'ask' }),
        )
      })
      const revokedFull = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(revokedFull).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })

      // 5. Lead swapped / model mutated DURING readiness -> CONFLICT.
      h.setReadinessHook(() => {
        h.db.defaultSessionSettingsRepository.saveProjectOverride(
          h.projectAId,
          makeSettings({
            lead: {
              agentId: 'codex',
              model: 'gpt-6.2-sol',
              effort: 'medium',
              speed: 'native',
              capability: 'write',
            },
            permissionMode: 'ask',
          }),
        )
      })
      const mutatedMidFlight = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(mutatedMidFlight).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })

      // 6. Project defaults reset to inherit DURING readiness -> CONFLICT.
      h.setReadinessHook(() => {
        h.db.defaultSessionSettingsRepository.resetProjectOverride(h.projectAId)
      })
      const resetMidFlight = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(resetMidFlight).toMatchObject({ ok: false, error: { code: 'CONFLICT' } })

      // 7. Re-save custom defaults, then archive project DURING readiness -> VALIDATION.
      h.setReadinessHook(null)
      expect(
        (
          await h.workspace.saveProjectDefaults({
            projectId: h.projectAId,
            settings: makeSettings(),
          })
        ).ok,
      ).toBe(true)
      h.setReadinessHook(() => {
        h.db.projectCatalogRepository.archive(h.projectAId, '2026-12-08T02:00:00.000Z')
      })
      const archivedMidFlight = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(archivedMidFlight).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })

      // 8. Already archived project fails upfront before readiness.
      h.setReadinessHook(null)
      h.readinessCalls.length = 0
      const archivedUpfront = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(archivedUpfront).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      expect(h.readinessCalls).toHaveLength(0)
    } finally {
      await h.defaultSettings.dispose()
      h.db.close()
    }
  })

  it('R03: form submit reuses covering 30s catalog cache with 0 secondary probes, preserves 4-slot LRU & fixed TTL, enforces live Lead readiness, and keeps saveSettings strictly uncached', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T01:00:00.000Z'))
    const h = await createHarness()
    try {
      const appDefaults = makeSettings() // claude + codex
      h.db.defaultSessionSettingsRepository.save(appDefaults)

      // Step 1: Opening creation form runs auto-keyed catalog discovery for [claude, codex].
      const prepared = await h.workspace.prepareCreation(h.projectAId)
      expect(prepared.ok).toBe(true)
      expect(h.inspectClaudeModels).toHaveBeenCalledTimes(1)
      expect(h.inspectCodexModels).toHaveBeenCalledTimes(1)

      const rawCompletedCatalogs: unknown = Reflect.get(h.defaultSettings, 'completedCatalogs')
      if (!(rawCompletedCatalogs instanceof Map)) {
        throw new Error('Expected completedCatalogs to be a Map')
      }
      expect(rawCompletedCatalogs.size).toBe(1)
      let initialCacheKey: unknown
      let initialEntry: unknown
      for (const [k, v] of rawCompletedCatalogs) {
        initialCacheKey = k
        initialEntry = v
        break
      }
      const originalExpiry = readExpiry(initialEntry)
      expect(typeof originalExpiry).toBe('number')

      // Step 2: Advance 10s, then submit form with subset [claude] only -> hits covering cache!
      vi.advanceTimersByTime(10_000)
      h.inspectClaudeModels.mockClear()
      h.inspectCodexModels.mockClear()
      h.readinessCalls.length = 0

      const subsetSettings = makeSettings({
        roles: [defaultBuiltInAdvisorRole('claude', { model: 'claude-opus-4-6', effort: 'high' })],
      })
      const created = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: subsetSettings,
      })
      expect(created.ok).toBe(true)
      if (!created.ok) throw new Error(created.error.message)
      // Zero secondary CLI model catalog probes!
      expect(h.inspectClaudeModels).not.toHaveBeenCalled()
      expect(h.inspectCodexModels).not.toHaveBeenCalled()
      // Live Lead readiness WAS re-checked after cache hit!
      expect(h.readinessCalls).toEqual([['claude']])
      // Zero aliasing / no 2nd cache slot / TTL NOT extended!
      expect(rawCompletedCatalogs.size).toBe(1)
      expect(readExpiry(rawCompletedCatalogs.get(initialCacheKey))).toBe(originalExpiry)

      // Step 3: Disk binary disappears within 30s cache window -> create MUST fail despite cache hit!
      h.readinessOverrides.set('claude', {
        agentId: 'claude',
        enabled: true,
        state: 'missing',
        checkedAt: '2026-12-08T01:00:10.000Z',
      })
      const createdAfterMissing = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: subsetSettings,
      })
      expect(createdAfterMissing.ok).toBe(false)
      expect(h.inspectClaudeModels).not.toHaveBeenCalled()
      h.readinessOverrides.delete('claude')

      // Step 3b: saveAsProjectDefaults: true MUST bypass the 30s cache (re-probes and rejects removed models).
      h.inspectClaudeModels.mockClear()
      h.inspectClaudeModels.mockResolvedValueOnce(makeCatalog('claude', ['claude-opus-4-6']))
      const savedDefaultsRemovedModel = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: subsetSettings, // requests claude-sonnet-4-5 which was just removed
        saveAsProjectDefaults: true,
      })
      expect(savedDefaultsRemovedModel).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      expect(h.inspectClaudeModels).toHaveBeenCalledTimes(1)

      // Step 4: saveSettings MUST keep allowCache: false (re-probes even within 30s).
      h.inspectClaudeModels.mockClear()
      const savedSessionSettings = await h.workspace.saveSettings({
        sessionId: created.value.session.id,
        settings: subsetSettings,
        expectedRevision: 1,
      })
      expect(savedSessionSettings.ok).toBe(true)
      expect(h.inspectClaudeModels).toHaveBeenCalledTimes(1)

      // Step 5: Different CWD (project B) or bumped catalogIdentity MUST NOT reuse project A's entry!
      h.inspectClaudeModels.mockClear()
      const createdB = await h.workspace.create({
        projectId: h.projectBId,
        sessionId: randomUUID(),
        settings: subsetSettings,
      })
      expect(createdB.ok).toBe(true)
      expect(h.inspectClaudeModels).toHaveBeenCalledTimes(1)

      h.inspectClaudeModels.mockClear()
      h.bumpIdentityEpoch()
      const createdAfterConfigChange = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: subsetSettings,
      })
      expect(createdAfterConfigChange.ok).toBe(true)
      expect(h.inspectClaudeModels).toHaveBeenCalledTimes(1)

      // Step 6: Advance past original 30s TTL -> entry expires and re-probes.
      h.inspectClaudeModels.mockClear()
      vi.advanceTimersByTime(31_000)
      const createdExpired = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: subsetSettings,
      })
      expect(createdExpired.ok).toBe(true)
      expect(h.inspectClaudeModels).toHaveBeenCalledTimes(1)

      // Step 7: Multi-entry covering cache picks newest matching entry (findLast) and preserves 4-slot LRU eviction.
      h.inspectClaudeModels.mockClear()
      h.inspectCodexModels.mockClear()
      // Older entry for projectA covers [claude, codex] with only claude-sonnet-4-5
      h.inspectClaudeModels.mockResolvedValueOnce(makeCatalog('claude', ['claude-sonnet-4-5']))
      await h.workspace.prepareCreation(h.projectAId, undefined)
      // Newer entry for projectA covers [claude, codex, agy] with claude-opus-4-6 added
      h.inspectClaudeModels.mockResolvedValueOnce(
        makeCatalog('claude', ['claude-sonnet-4-5', 'claude-opus-4-6']),
      )
      await h.workspace.prepareCreation(h.projectAId, ['claude', 'codex', 'agy'])
      h.inspectClaudeModels.mockClear()
      // Creating with claude-opus-4-6 only succeeds if findLast picks the NEWER covering entry without re-probing!
      const opusSettings = makeSettings({
        lead: {
          agentId: 'claude',
          model: 'claude-opus-4-6',
          effort: 'medium',
          speed: 'native',
          capability: 'write',
        },
        roles: [defaultBuiltInAdvisorRole('claude', { model: 'claude-opus-4-6', effort: 'high' })],
      })
      const newestHit = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: opusSettings,
      })
      expect(newestHit.ok).toBe(true)
      expect(h.inspectClaudeModels).not.toHaveBeenCalled()

      // Fill past 4 distinct CWD cache slots -> LRU stays capped at 4 entries!
      for (let i = 1; i <= 5; i += 1) {
        const extraProjectId = randomUUID()
        h.db.projectCatalogRepository.add({
          id: extraProjectId,
          name: `Extra-${i}`,
          directoryPath: join(tmpdir(), `pact-lru-${extraProjectId}`),
          kind: 'directory',
          createdAt: '2026-12-08T01:00:00.000Z',
        })
        // oxlint-disable-next-line eslint/no-await-in-loop -- Sequential LRU population check.
        await h.workspace.prepareCreation(extraProjectId)
      }
      expect(rawCompletedCatalogs.size).toBeLessThanOrEqual(4)
    } finally {
      await h.defaultSettings.dispose()
      h.db.close()
    }
  })

  it('R01: validateProjectDefaultsForQuickCreate aborts cleanly on dispose and returns RpcResult instead of rejecting', async () => {
    const h = await createHarness()
    try {
      expect(
        (
          await h.workspace.saveProjectDefaults({
            projectId: h.projectAId,
            settings: makeSettings(),
          })
        ).ok,
      ).toBe(true)

      let observedSignal: AbortSignal | undefined
      let releaseReadiness!: () => void
      const readinessStarted = new Promise<void>((markStarted) => {
        h.setReadinessHook(async (_agents, signal) => {
          observedSignal = signal
          markStarted()
          await new Promise<void>((done) => {
            releaseReadiness = done
          })
        })
      })

      const pending = h.defaultSettings.validateProjectDefaultsForQuickCreate(h.projectAId)
      await readinessStarted
      const disposePromise = h.defaultSettings.dispose()
      expect(observedSignal?.aborted).toBe(true)
      releaseReadiness()
      const result = await pending
      await disposePromise
      expect(result).toMatchObject({ ok: false, error: { code: 'RUNTIME_UNAVAILABLE' } })
    } finally {
      await h.defaultSettings.dispose()
      h.db.close()
    }
  })

  it('Astra Finding 1 & Advisory 2: maps deterministic Lead unavailability to VALIDATION (preserving diagnostic & non-protocol message), keeps probe errors RUNTIME_UNAVAILABLE, and attaches localization messageKeys', async () => {
    const h = await createHarness()
    try {
      expect(
        (
          await h.workspace.saveProjectDefaults({
            projectId: h.projectAId,
            settings: makeSettings(),
          })
        ).ok,
      ).toBe(true)

      // 1a. Lead authentication_required -> deterministic VALIDATION (never UNCERTAIN on remote, never legacy protocol sentinel).
      h.readinessOverrides.set('claude', {
        agentId: 'claude',
        enabled: true,
        state: 'authentication_required',
        checkedAt: '2026-12-08T01:00:00.000Z',
      })
      const authFailed = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(authFailed.ok).toBe(false)
      if (authFailed.ok) throw new Error('Expected Lead auth failure')
      expect(authFailed.error.code).toBe('VALIDATION')
      expect(authFailed.error.message).not.toBe('Invalid create session input.')
      expect(authFailed.error.message.length).toBeGreaterThan(0)

      // 1b. Lead missing -> VALIDATION.
      h.readinessOverrides.set('claude', {
        agentId: 'claude',
        enabled: true,
        state: 'missing',
        checkedAt: '2026-12-08T01:00:00.000Z',
      })
      const missingFailed = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(missingFailed).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })

      // 1c. Lead ready without executablePath -> VALIDATION.
      h.readinessOverrides.set('claude', {
        agentId: 'claude',
        enabled: true,
        state: 'ready',
        checkedAt: '2026-12-08T01:00:00.000Z',
      })
      const noExecFailed = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(noExecFailed).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      h.readinessOverrides.delete('claude')

      // 1d. Genuine readiness probe error -> stays RUNTIME_UNAVAILABLE.
      h.setReadinessResultOverride(async () => ({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Readiness inspector crashed.' },
      }))
      const probeFailed = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        useProjectDefaults: true,
      })
      expect(probeFailed).toMatchObject({
        ok: false,
        error: { code: 'RUNTIME_UNAVAILABLE', message: 'Readiness inspector crashed.' },
      })
      h.setReadinessResultOverride(null)

      // 2a. Inactive project defaults conflict attaches messageKey.
      const inactiveConflict = h.defaultSettings.readCustomProjectDefaultsSnapshot(h.projectBId)
      expect(inactiveConflict).toMatchObject({
        ok: false,
        error: {
          code: 'CONFLICT',
          message: 'Project custom session defaults are no longer active.',
          messageKey: 'session_create.error.project_defaults_inactive',
        },
      })

      // 2b. Unexpected quick-create validation error attaches messageKey.
      h.setPrepareEnvironmentHook(() => {
        throw new Error('Unexpected environment failure')
      })
      const internalFailure = await h.defaultSettings.validateProjectDefaultsForQuickCreate(
        h.projectAId,
      )
      expect(internalFailure).toMatchObject({
        ok: false,
        error: {
          code: 'INTERNAL',
          message: 'Project session defaults could not be validated.',
          messageKey: 'session_create.error.project_defaults_validation_failed',
        },
      })
      h.setPrepareEnvironmentHook(null)
    } finally {
      await h.defaultSettings.dispose()
      h.db.close()
    }
  })

  it('Astra Finding 3 & Advisory 1: re-verifies catalogIdentity after checkLeadReadiness on exact & covering cache hits, enforces deadline, and picks newest collectedSeq even after LRU promotion', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-08T01:00:00.000Z'))
    const h = await createHarness()
    try {
      const subsetSettings = makeSettings({
        roles: [
          defaultBuiltInAdvisorRole('claude', { model: 'claude-sonnet-4-5', effort: 'high' }),
        ],
      })

      // 1. Exact cache hit: catalogIdentity changes during checkLeadReadiness -> runs one uncached refresh & rejects dropped model.
      await h.workspace.prepareCreation(h.projectAId, ['claude'])
      h.inspectClaudeModels.mockClear()
      let bumpedExact = false
      h.setReadinessHook(() => {
        if (bumpedExact) return
        bumpedExact = true
        h.bumpIdentityEpoch()
      })
      h.inspectClaudeModels.mockResolvedValueOnce(makeCatalog('claude', ['claude-opus-4-6']))
      const exactStale = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: subsetSettings,
      })
      expect(exactStale).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      expect(h.inspectClaudeModels).toHaveBeenCalledTimes(1)
      h.setReadinessHook(null)

      // 2. Covering cache hit: catalogIdentity changes during checkLeadReadiness -> runs one uncached refresh & rejects dropped model.
      h.inspectClaudeModels.mockResolvedValueOnce(
        makeCatalog('claude', ['claude-sonnet-4-5', 'claude-opus-4-6']),
      )
      await h.workspace.prepareCreation(h.projectAId, ['claude', 'codex'])
      h.inspectClaudeModels.mockClear()
      let bumpedCovering = false
      h.setReadinessHook(() => {
        if (bumpedCovering) return
        bumpedCovering = true
        h.bumpIdentityEpoch()
      })
      h.inspectClaudeModels.mockResolvedValueOnce(makeCatalog('claude', ['claude-opus-4-6']))
      const coveringStale = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: subsetSettings,
      })
      expect(coveringStale).toMatchObject({ ok: false, error: { code: 'VALIDATION' } })
      expect(h.inspectClaudeModels).toHaveBeenCalledTimes(1)
      h.setReadinessHook(null)

      // 3. Deadline reached before post-readiness uncached refresh -> rejects without starting an extra probe.
      h.inspectClaudeModels.mockResolvedValueOnce(makeCatalog('claude', ['claude-sonnet-4-5']))
      await h.workspace.prepareCreation(h.projectAId, ['claude', 'codex'])
      h.inspectClaudeModels.mockClear()
      let bumpedDeadline = false
      h.setReadinessHook(() => {
        if (bumpedDeadline) return
        bumpedDeadline = true
        h.bumpIdentityEpoch()
        vi.advanceTimersByTime(43_000)
      })
      const expiredDuringReadiness = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: subsetSettings,
      })
      expect(expiredDuringReadiness.ok).toBe(false)
      expect(h.inspectClaudeModels).not.toHaveBeenCalled()
      h.setReadinessHook(null)

      // 4. Advisory 1: LRU promotion of older covering entry A MUST NOT beat newer collectedSeq entry B.
      vi.advanceTimersByTime(31_000)
      h.inspectClaudeModels.mockReset()
      // Older entry A covers [claude, codex, agy] with only claude-sonnet-4-5 (collectedSeq = older).
      h.inspectClaudeModels.mockResolvedValueOnce(makeCatalog('claude', ['claude-sonnet-4-5']))
      await h.workspace.prepareCreation(h.projectAId, ['claude', 'codex', 'agy'])
      // Newer entry B covers [claude, codex] with claude-opus-4-6 added (collectedSeq = newer).
      h.inspectClaudeModels.mockResolvedValueOnce(
        makeCatalog('claude', ['claude-sonnet-4-5', 'claude-opus-4-6']),
      )
      await h.workspace.prepareCreation(h.projectAId, ['claude', 'codex'])
      // Promote older entry A to MRU position via an exact cache read on [claude, codex, agy]!
      h.inspectClaudeModels.mockClear()
      await h.workspace.prepareCreation(h.projectAId, ['claude', 'codex', 'agy'])
      expect(h.inspectClaudeModels).not.toHaveBeenCalled()

      // Covering lookup for [claude] requesting claude-opus-4-6 MUST still pick newer collectedSeq entry B (0 probes)!
      const opusOnly = makeSettings({
        lead: {
          agentId: 'claude',
          model: 'claude-opus-4-6',
          effort: 'medium',
          speed: 'native',
          capability: 'write',
        },
        roles: [defaultBuiltInAdvisorRole('claude', { model: 'claude-opus-4-6', effort: 'high' })],
      })
      const pickedNewerCollected = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: opusOnly,
      })
      expect(pickedNewerCollected.ok).toBe(true)
      expect(h.inspectClaudeModels).not.toHaveBeenCalled()

      // 5. Astra Round 2 Advisory: catalogIdentity changes while initial checkLeadReadiness failed ->
      // uncached refresh recomputes Lead readiness from fresh collected.preparation (succeeds when fresh Lead is ready with executablePath, rejects when missing executablePath).
      h.inspectClaudeModels.mockReset()
      h.inspectClaudeModels.mockResolvedValue(
        makeCatalog('claude', ['claude-sonnet-4-5', 'claude-opus-4-6']),
      )
      await h.workspace.prepareCreation(h.projectAId, ['claude', 'codex'])
      h.inspectClaudeModels.mockClear()
      let refreshCycle = 0
      h.setReadinessHook(() => {
        refreshCycle += 1
        if (refreshCycle === 1) {
          // First check (checkLeadReadiness) observes Lead temporarily missing while config identity changes.
          h.readinessOverrides.set('claude', {
            agentId: 'claude',
            enabled: true,
            state: 'missing',
            checkedAt: '2026-12-08T01:01:00.000Z',
          })
          h.bumpIdentityEpoch()
        } else {
          // Second check (uncached refresh) observes Lead recovered with valid executablePath.
          h.readinessOverrides.delete('claude')
        }
      })
      const recoveredAfterRefresh = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: subsetSettings,
      })
      expect(recoveredAfterRefresh.ok).toBe(true)
      expect(h.inspectClaudeModels).toHaveBeenCalledTimes(1)

      // Refreshed Lead ready WITHOUT executablePath MUST still reject (and does not spawn inspectClaudeModels without an executablePath)!
      await h.workspace.prepareCreation(h.projectAId, ['claude', 'codex'])
      h.inspectClaudeModels.mockClear()
      h.readinessCalls.length = 0
      refreshCycle = 0
      h.setReadinessHook(() => {
        refreshCycle += 1
        if (refreshCycle === 1) {
          h.bumpIdentityEpoch()
        } else {
          h.readinessOverrides.set('claude', {
            agentId: 'claude',
            enabled: true,
            state: 'ready',
            checkedAt: '2026-12-08T01:01:05.000Z',
          })
        }
      })
      const refreshedNoExec = await h.workspace.create({
        projectId: h.projectAId,
        sessionId: randomUUID(),
        settings: subsetSettings,
      })
      expect(refreshedNoExec.ok).toBe(false)
      expect(h.readinessCalls).toHaveLength(2)
      expect(h.inspectClaudeModels).not.toHaveBeenCalled()
      h.readinessOverrides.delete('claude')
      h.setReadinessHook(null)
    } finally {
      await h.defaultSettings.dispose()
      h.db.close()
    }
  })
})
