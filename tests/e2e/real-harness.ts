import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { lstat, open, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type {
  AgentModelCatalog,
  AgentModelOption,
  ConversationSnapshot,
  DesktopBridge,
  RuntimeAgentId,
} from '../../packages/contracts/src/index.js'

import { diagnosticRecordSchema } from '../../packages/contracts/src/diagnostics.js'
import { quitPact, recordQuitFailure } from './native-quit.js'
import { DEFAULT_REAL_AGY_MODEL } from './provider-environment.js'
import { ReadonlyFixtureDatabase } from './readonly-fixture-database.js'
import { resolveRealConfiguredModel } from './real-model-selection.js'
import {
  createRuntimeFixture,
  test,
  type RuntimeFixture,
  type RuntimeFixtureOptions,
} from './runtime-fixture.js'

const maxRuns = 128
const maxBodyBytes = 8 * 1024 * 1024

/** Keep only fixed startup enums before this fixture's cleanup removes its private logs. */
async function readCatalogFailures(fixture: RuntimeFixture): Promise<unknown> {
  try {
    const path = join(dirname(fixture.databaseFile), 'logs/development/pact-0.jsonl')
    const info = await lstat(path)
    if (!info.isFile() || info.isSymbolicLink() || info.size > 64 * 1024)
      return { status: 'unavailable' }
    const file = await open(path, 'r')
    try {
      const bytes = Buffer.alloc(info.size)
      const { bytesRead } = await file.read(bytes, 0, bytes.length, 0)
      const lines = bytes.subarray(0, bytesRead).toString('utf8').split('\n')
      if (lines.length > 256) return { status: 'unavailable' }
      const events = lines.flatMap((line) => {
        if (!line) return []
        const parsed = diagnosticRecordSchema.safeParse(JSON.parse(line))
        if (!parsed.success || !parsed.data.settingsCatalogPhase) return []
        return [
          {
            phase: parsed.data.settingsCatalogPhase,
            failure: parsed.data.settingsCatalogFailure ?? 'other',
            ...(parsed.data.settingsCatalogIdentity
              ? { identity: parsed.data.settingsCatalogIdentity }
              : {}),
          },
        ]
      })
      return events.length <= 32 ? { status: 'observed', events } : { status: 'overflow' }
    } finally {
      await file.close()
    }
  } catch {
    return { status: 'unavailable' }
  }
}

export interface RealWorkspace {
  fixture: RuntimeFixture
  app: ElectronApplication
  page: Page
  projectId: string
  projectDirectory: string
  sessionId: string
  activePair?: readonly [RuntimeAgentId, RuntimeAgentId]
  readyAgents?: readonly RuntimeAgentId[]
  strictInitialReadiness?: boolean
}

/** Observe the same readiness state that actually gates the Composer; allow one explicit UI Retry unless strict. */
export async function waitForWindowsRuntimeReady(
  page: Page,
  fixture: RuntimeFixture,
  options: { strictInitialReadiness?: boolean } = {},
): Promise<void> {
  const deadline = Date.now() + 30_000
  const remaining = (): number => Math.max(1, deadline - Date.now())
  const enabled = page.locator('[data-agent-actions="enabled"]')
  const notice = page.getByRole('alert').filter({ hasText: 'Agent actions paused.' })
  await enabled.or(notice).first().waitFor({ state: 'visible', timeout: remaining() })
  if (!(await enabled.count())) {
    const original = fixture.redactDiagnostic(await notice.innerText())
    if (options.strictInitialReadiness) {
      throw new Error(`Runtime preparation remained unavailable on strict startup: ${original}`)
    }
    const path = test.info().outputPath('windows-initial-readiness.json')
    await writeFile(path, JSON.stringify({ initialNotice: original }))
    await test.info().attach('windows-initial-readiness', { path, contentType: 'application/json' })
    const retry = notice.getByRole('button', { name: 'Retry', exact: true })
    await retry.click({ timeout: remaining() })
    try {
      await enabled.waitFor({ state: 'visible', timeout: remaining() })
    } catch {
      // The Retry button stays enabled while checking, so it cannot signal completion.
      throw new Error(`Runtime preparation remained unavailable after one UI Retry: ${original}`)
    }
  }
  await expect(notice).toHaveCount(0, { timeout: remaining() })
}

async function waitForAgentsReady(page: Page, agents: readonly RuntimeAgentId[]): Promise<void> {
  await expect
    .poll(
      async () =>
        page.evaluate(async (expected) => {
          const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
          const state = await bridge.getRuntimePreparation()
          return state.ok
            ? expected.map(
                (id) => state.value.agents.find((agent) => agent.agentId === id)?.state ?? null,
              )
            : []
        }, agents),
      { timeout: 30_000 },
    )
    .toEqual(agents.map(() => 'ready'))
}

export async function launchRealWorkspace(
  name: string,
  options: Pick<
    RuntimeFixtureOptions,
    'transportFault' | 'activePair' | 'providerProfile' | 'configuration'
  > & {
    readyAgents?: readonly RuntimeAgentId[]
    strictInitialReadiness?: boolean
  } = {},
): Promise<RealWorkspace> {
  const { strictInitialReadiness, readyAgents, ...fixtureOptions } = options
  const expectedPair: readonly [RuntimeAgentId, RuntimeAgentId] = options.activePair ?? [
    'claude',
    'codex',
  ]
  const expectedReadyAgents: readonly RuntimeAgentId[] = readyAgents ?? expectedPair
  const inferredProfile =
    fixtureOptions.providerProfile ??
    (expectedReadyAgents.includes('agy') && expectedReadyAgents.includes('claude')
      ? 'all'
      : undefined)
  const fixture = await createRuntimeFixture({
    mode: 'real',
    ...fixtureOptions,
    ...(inferredProfile ? { providerProfile: inferredProfile } : {}),
  })
  try {
    const projectDirectory = await fixture.createProjectDirectory(name)
    const app = await fixture.launch()
    const page = await app.firstWindow()
    await waitForWindowsRuntimeReady(
      page,
      fixture,
      strictInitialReadiness ? { strictInitialReadiness: true } : {},
    )
    await waitForAgentsReady(page, expectedReadyAgents)
    await app.evaluate(({ dialog }, path) => {
      Reflect.set(dialog, 'showOpenDialog', async () => ({ canceled: false, filePaths: [path] }))
    }, projectDirectory)
    await page.getByRole('button', { name: 'Add project', exact: true }).click()
    await expect(
      page.getByRole('button', { name: `Collapse Project ${name}`, exact: true }),
    ).toBeVisible()
    const projectId = await page.evaluate(async (selectedPath) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const catalog = await bridge.getProjectCatalog()
      if (!catalog.ok) throw new Error('Project catalog unavailable')
      const project = catalog.value.projects.find((row) => row.directoryPath === selectedPath)
      if (!project) throw new Error('Owned Project was not created')
      return project.id
    }, projectDirectory)
    await page.getByRole('button', { name: `New Session in ${name}` }).focus()
    await page.getByRole('button', { name: `New Session in ${name}` }).click()
    await page
      .getByRole('button', { name: 'Create Session' })
      .click()
      .catch(async () => {
        throw new Error(
          JSON.stringify({
            failure: 'Session creation failed',
            catalogFailureDiagnostics: await readCatalogFailures(fixture),
          }),
        )
      })
    await expect(page.getByRole('heading', { name: 'New session', exact: true })).toBeVisible()
    await expect
      .poll(
        () =>
          page.evaluate(async (id) => {
            const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
            const catalog = await bridge.getSessionCatalog(id)
            return catalog.ok ? catalog.value.sessions.length : 0
          }, projectId),
        { timeout: 15_000 },
      )
      .toBe(1)
    const sessionId = await page.evaluate(async (id) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const catalog = await bridge.getSessionCatalog(id)
      if (!catalog.ok || catalog.value.sessions.length !== 1)
        throw new Error('Owned Session was not created exactly once')
      return catalog.value.sessions[0]!.id
    }, projectId)
    await expect(page.getByRole('combobox', { name: 'Message' })).toBeEnabled({ timeout: 15_000 })
    return {
      fixture,
      app,
      page,
      projectId,
      projectDirectory,
      sessionId,
      activePair: expectedPair,
      readyAgents: expectedReadyAgents,
      ...(strictInitialReadiness ? { strictInitialReadiness: true } : {}),
    }
  } catch (error) {
    try {
      await fixture.dispose()
    } catch (cleanup) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- Preserve both sanitized messages without an unsafe raw cause.
      throw new Error(
        fixture.redactDiagnostic(
          `${error instanceof Error ? error.message : 'Real workspace launch failed'}; cleanup: ${cleanup instanceof Error ? cleanup.message : 'Unconfirmed fixture cleanup'}`,
        ),
      )
    }
    throw error
  }
}

export async function addRealSession(context: RealWorkspace, title: string): Promise<string> {
  // Use the product action so its Catalog cache and selected row update together.
  const previous = context.page.locator('[data-session-menu]:has(button[data-selected="true"])')
  const previousId =
    (await previous.count()) === 1
      ? await previous.getAttribute('data-session-menu')
      : context.sessionId
  const navigation = context.page.getByRole('navigation', { name: 'Projects and Sessions' })
  await navigation.evaluate((element) => {
    element.scrollTop = 0
  })
  const project = context.page.locator(`[data-project-menu="${context.projectId}"]`)
  const create = project.getByRole('button', { name: /^New Session in /u })
  await create.focus()
  await create.click()
  await context.page.getByRole('button', { name: 'Create Session', exact: true }).click()
  await expect(
    context.page.getByRole('button', { name: 'Create Session', exact: true }),
  ).toHaveCount(0)
  const selected = navigation.locator('[data-session-menu]:has(button[data-selected="true"])')
  await expect(selected).toHaveCount(1)
  const id = await selected.getAttribute('data-session-menu')
  if (!id) throw new Error('New Session selected identity unavailable')
  await context.page.getByRole('heading', { name: 'New session', exact: true }).hover()
  await context.page.getByRole('button', { name: 'Rename Session', exact: true }).click()
  await context.page.getByRole('textbox', { name: 'Session title' }).fill(title)
  await context.page.getByRole('button', { name: 'Save Session title', exact: true }).click()
  await expect(context.page.getByRole('heading', { name: title, exact: true })).toBeVisible()
  if (previousId) await selectRealSession(context, previousId)
  return id
}

export async function selectRealSession(context: RealWorkspace, id: string): Promise<void> {
  const navigation = context.page.getByRole('navigation', { name: 'Projects and Sessions' })
  await expect(navigation).toBeVisible()
  await navigation.evaluate((element) => {
    element.scrollTop = 0
  })
  const projectButton = context.page
    .locator(`[data-project-menu="${context.projectId}"] button[data-nav-primary]`)
    .first()
  await expect(projectButton).toBeVisible()
  if ((await projectButton.getAttribute('aria-expanded')) === 'false') await projectButton.click()
  const selected = context.page.locator(`[data-session-menu="${id}"] button[data-nav-primary]`)
  const deadline = Date.now() + 30_000
  let moves = 0
  // oxlint-disable-next-line no-await-in-loop -- The next virtual range depends on the current row's visibility.
  while (!(await selected.isVisible())) {
    if (++moves > 128 || Date.now() > deadline)
      throw new Error('Owned Session is unavailable in the paginated Catalog')
    const more = context.page
      .locator(`[data-drop-project="${context.projectId}"][data-drop-group=""]`)
      .getByRole('button', {
        name: /^(?:Load more Sessions in |Refresh Sessions$|Load newer Sessions$)/u,
      })
      .first()
    // oxlint-disable-next-line no-await-in-loop -- Each real UI page must settle before the next Catalog action.
    if (await more.isVisible()) await more.click()
    else {
      // oxlint-disable-next-line no-await-in-loop -- Scroll through the bounded virtual Catalog rather than bypassing its UI.
      await navigation.evaluate((element) => {
        element.scrollTop += Math.max(100, element.clientHeight - 40)
      })
    }
    // oxlint-disable-next-line no-await-in-loop -- Wait for the current virtual range to render before inspecting the next.
    await context.page.evaluate(
      () => new Promise<void>((done) => requestAnimationFrame(() => done())),
    )
  }
  await selected.click()
  await expect(context.page.getByRole('combobox', { name: 'Message' })).toBeVisible()
}

export async function sendRealMessage(
  context: RealWorkspace,
  content: string,
  route: 'primary' | 'claude' | 'codex' | 'agy' | { roleSlug: string } = 'primary',
): Promise<void> {
  if (content.length > 100_000) throw new Error('Real message exceeds the product input bound')
  const composer = context.page.getByRole('combobox', { name: 'Message' })
  await expect(composer).toBeEnabled({ timeout: 20_000 })
  let targetSlug: string | undefined
  if (typeof route === 'object') {
    targetSlug = route.roleSlug
  } else if (route !== 'primary') {
    const selected = context.page.locator('[data-session-menu]:has(button[data-selected="true"])')
    const activeSessionId =
      (await selected.count()) === 1
        ? ((await selected.getAttribute('data-session-menu')) ?? context.sessionId)
        : context.sessionId
    const resolved = await context.page.evaluate(
      async ({ sessionId, wanted }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const state = await bridge.getSessionSettings(sessionId)
        if (!state.ok) return { kind: 'error' as const, message: state.error.message }
        const settings = state.value.session.settings
        if (settings.lead.agentId === wanted) return { kind: 'lead' as const }
        const activeRoles = settings.roles.filter((role) => !role.retiredAt)
        const role =
          activeRoles.find((entry) => entry.agentId === wanted && entry.capability === 'write') ??
          activeRoles.find((entry) => entry.agentId === wanted)
        return role
          ? { kind: 'role' as const, slug: role.slug }
          : { kind: 'missing' as const, message: `No active role configured for ${wanted}` }
      },
      { sessionId: activeSessionId, wanted: route },
    )
    if (resolved.kind === 'error' || resolved.kind === 'missing') {
      throw new Error(resolved.message)
    }
    if (resolved.kind === 'role') targetSlug = resolved.slug
  }
  if (!targetSlug) {
    await composer.fill(content)
  } else {
    await composer.fill('@' + targetSlug)
    await context.page
      .getByRole('option', {
        name: new RegExp(`@${targetSlug}(?:\\b|\\s|$)`, 'u'),
      })
      .first()
      .click()
    await expect.poll(() => composer.textContent()).toBe('@' + targetSlug + ' ')
    await context.page.evaluate(
      () => new Promise<void>((done) => requestAnimationFrame(() => done())),
    )
    await composer.press('End')
    if (/[\r\n]/u.test(content)) await context.page.keyboard.insertText(content)
    else await composer.pressSequentially(content)
  }
  await composer.press('Enter')
}

export async function ensureRealWritableRole(
  ctx: RealWorkspace,
  agentId: RuntimeAgentId,
  slug = 'worker',
  displayName = 'Worker',
): Promise<void> {
  const selected = ctx.page.locator('[data-session-menu]:has(button[data-selected="true"])')
  const activeSessionId =
    (await selected.count()) === 1
      ? ((await selected.getAttribute('data-session-menu')) ?? ctx.sessionId)
      : ctx.sessionId
  const alreadyPresent = await ctx.page.evaluate(
    async ({ sessionId, wantedAgentId, wantedSlug }) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const state = await bridge.getSessionSettings(sessionId)
      if (!state.ok) return false
      return state.value.session.settings.roles.some(
        (role) =>
          !role.retiredAt &&
          role.slug === wantedSlug &&
          role.agentId === wantedAgentId &&
          role.capability === 'write',
      )
    },
    { sessionId: activeSessionId, wantedAgentId: agentId, wantedSlug: slug },
  )
  if (alreadyPresent) return
  const closeButton = ctx.page.getByRole('button', { name: 'Close Session settings', exact: true })
  if ((await closeButton.count()) === 0) {
    await ctx.page.getByRole('button', { name: 'Session settings', exact: true }).click()
  }
  const addRoleButton = ctx.page.getByRole('button', { name: 'Add role', exact: true })
  await expect(addRoleButton).toBeVisible({ timeout: 30_000 })
  await expect(addRoleButton).toBeEnabled({ timeout: 30_000 })
  await addRoleButton.click()
  await ctx.page.getByLabel('Display name').fill(displayName)
  await ctx.page.getByLabel('@slug').fill(slug)
  await ctx.page.getByLabel('Specialty').fill(`Persistent ${agentId} worker role`)
  await ctx.page.getByRole('button', { name: 'Can edit files', exact: true }).click()
  await ctx.page.getByLabel('Role Agent CLI').selectOption(agentId)
  await ctx.page.getByRole('button', { name: 'Save role', exact: true }).click()
  const saveChanges = ctx.page.getByRole('button', { name: 'Save changes', exact: true })
  await expect(saveChanges).toBeEnabled({ timeout: 30_000 })
  await saveChanges.click()
  await expect(ctx.page.getByText('Up to date', { exact: true })).toBeVisible({ timeout: 30_000 })
  await closeButton.click()
  await expect(closeButton).toHaveCount(0)
}

/** Choose through the UI so Send observes the same committed Session revision. */
export async function selectRealAskPermission(
  context: RealWorkspace,
  agentId: RuntimeAgentId,
): Promise<void> {
  const selected = context.page.locator('[data-session-menu]:has(button[data-selected="true"])')
  const activeSessionId =
    (await selected.count()) === 1
      ? ((await selected.getAttribute('data-session-menu')) ?? context.sessionId)
      : context.sessionId
  const trigger = context.page.locator(
    `button[popovertarget="permissions-${activeSessionId}-${agentId}"]`,
  )
  await expect(trigger).toBeVisible()
  const expectedAria = 'Lead permissions for the next task: Ask for approval'
  if ((await trigger.getAttribute('aria-label')) !== expectedAria) {
    await trigger.click()
    const menu = context.page.locator(`#permissions-${activeSessionId}-${agentId}`)
    await menu.getByRole('button', { name: /^Ask for approval/u }).click()
    await expect(menu).toBeHidden()
  }
  await expect(trigger).toHaveAttribute('aria-label', expectedAria)
}

const PREFERRED_UNCONFIGURED_MODELS: Record<RuntimeAgentId, (entry: AgentModelOption) => boolean> =
  {
    codex: (entry) => entry.id === 'gpt-6-luna' || entry.resolvedModel === 'gpt-6-luna',
    claude: (entry) =>
      entry.id === 'claude-haiku-5-5' ||
      Boolean(entry.resolvedModel?.startsWith('claude-haiku-5-5')),
    agy: (entry) => entry.id === DEFAULT_REAL_AGY_MODEL,
  }

/** Resolve the configured model (or preferred cheap default when unconfigured) and low effort. */
export function resolveRealModelAndEffortTarget(
  agentId: RuntimeAgentId,
  catalog: AgentModelCatalog,
  configuredModel: string | null,
  currentModel: string | null,
): { model: AgentModelOption; effort: string | null } {
  const model = configuredModel
    ? resolveRealConfiguredModel(catalog, configuredModel, currentModel)
    : (() => {
        if (catalog.status !== 'available' || catalog.models.length === 0) {
          throw new Error(`Available CLI catalog is required for ${agentId}`)
        }
        return (
          catalog.models.find(PREFERRED_UNCONFIGURED_MODELS[agentId]) ??
          catalog.models.find((entry) => entry.id === currentModel) ??
          catalog.models[0]!
        )
      })()
  const effort = model.supportedEfforts.includes('low')
    ? 'low'
    : (model.supportedEfforts[0] ?? null)
  return { model, effort }
}

export async function selectRealConfiguredEffort(
  ctx: RealWorkspace,
  agentIds: readonly RuntimeAgentId[] = ['claude', 'codex'],
  primaryAgentId?: RuntimeAgentId,
): Promise<void> {
  if (agentIds.length < 1 || agentIds.length > 2 || new Set(agentIds).size !== agentIds.length)
    throw new Error('Real effort selection requires one or two unique Agents')
  // Keep the configured wire model while choosing an actual native alias/effort.
  const state = await ctx.page.evaluate(async (sessionId) => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    return bridge.getSessionSettings(sessionId)
  }, ctx.sessionId)
  if (!state.ok) throw new Error('Actual Session settings are unavailable')
  const previous = state.value.session.settings,
    models = ctx.fixture.readConfigurationModels()
  const nextLeadAgentId = primaryAgentId ?? previous.lead.agentId
  const counterpartAgentId =
    primaryAgentId && agentIds.length === 2
      ? agentIds.find((candidate) => candidate !== nextLeadAgentId)
      : undefined
  const selections = new Map<RuntimeAgentId, { model: string; effort: string | null }>()
  for (const agent of agentIds) {
    const catalog = state.value.modelCatalogs[agent]
    if (!catalog) throw new Error(`Missing model catalog for ${agent}`)
    const configuredModel =
      agent === 'claude' ? models.claude : agent === 'codex' ? models.codex : (models.agy ?? null)
    const currentModel =
      previous.lead.agentId === agent
        ? previous.lead.model
        : (previous.roles.find((role) => role.agentId === agent)?.model ?? null)
    const { model, effort } = resolveRealModelAndEffortTarget(
      agent,
      catalog,
      configuredModel,
      currentModel,
    )
    selections.set(agent, { model: model.id, effort })
  }
  const leadSelection = selections.get(nextLeadAgentId)
  const saved = await ctx.page.evaluate(
    async ({ sessionId, settings }) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      return bridge.saveSessionSettings({
        sessionId,
        settings,
      })
    },
    {
      sessionId: ctx.sessionId,
      settings: {
        lead: {
          ...previous.lead,
          agentId: nextLeadAgentId,
          ...(leadSelection ? { model: leadSelection.model, effort: leadSelection.effort } : {}),
        },
        roles: previous.roles
          .filter((role) => !role.retiredAt)
          .map((role) => {
            const nextRoleAgentId =
              role.isBuiltin && counterpartAgentId ? counterpartAgentId : role.agentId
            const roleSelection = selections.get(nextRoleAgentId)
            const next: {
              id: string
              slug: string
              isBuiltin: boolean
              displayName: string
              specialty: string
              capability: typeof role.capability
              writeScope?: typeof role.writeScope
              agentId: typeof role.agentId
              model: string | null
              effort: string | null
              speed?: typeof role.speed
              instructions: string
              position: number
              definitionRevision: number
            } = {
              id: role.id,
              slug: role.slug,
              isBuiltin: role.isBuiltin,
              displayName: role.displayName,
              specialty: role.specialty,
              capability: role.capability,
              agentId: nextRoleAgentId,
              model: roleSelection ? roleSelection.model : role.model,
              effort: roleSelection ? roleSelection.effort : role.effort,
              instructions: role.instructions,
              position: role.position,
              definitionRevision: role.definitionRevision,
            }
            if (role.writeScope !== undefined) next.writeScope = role.writeScope
            if (role.speed !== undefined) next.speed = role.speed
            return next
          }),
      },
    },
  )
  expect(saved.ok).toBe(true)
}

export async function readRealConversation(
  context: RealWorkspace,
  sessionId = context.sessionId,
): Promise<ConversationSnapshot> {
  const database = ReadonlyFixtureDatabase.open(context.fixture)
  try {
    const snapshot = database.conversationRepository.read(sessionId)
    if (
      snapshot.runs.length > maxRuns ||
      Buffer.byteLength(JSON.stringify(snapshot)) > maxBodyBytes
    )
      throw new Error('Real observation exceeds its count/byte bound')
    return snapshot
  } finally {
    database.close()
  }
}

/** Cold test observer reads indexed scalar Run state; never polls complete transcript bodies. */
export async function waitForRealCompletion(
  context: RealWorkspace,
  count: number,
  sessionId = context.sessionId,
  previousFailures: readonly string[] = [],
  signal?: AbortSignal,
): Promise<ConversationSnapshot> {
  if (count > maxRuns) throw new Error('Real case exceeds its model-Run bound')
  let failedNative: { sessionId: string; turnId: string | null } | undefined
  const database = ReadonlyFixtureDatabase.open(context.fixture)
  try {
    await expect
      .poll(
        () => {
          if (signal?.aborted)
            throw new Error('Real completion observer was cancelled by its owner')
          const rows = database.drizzle.query.agentRuns
            .findMany({
              where: (fields, { eq }) => eq(fields.sessionId, sessionId),
              columns: {
                id: true,
                agentId: true,
                status: true,
                failureKind: true,
                failureMessage: true,
                nativeSessionId: true,
                nativeTurnId: true,
              },
              limit: maxRuns + 1,
            })
            .sync()
          if (rows.length > maxRuns) throw new Error('Real case exceeded its Run capacity')
          const failure = rows.find(
            (row) =>
              !previousFailures.includes(row.id) && ['failed', 'interrupted'].includes(row.status),
          )
          if (failure) {
            if (failure.agentId === 'codex' && failure.nativeSessionId)
              failedNative = {
                sessionId: failure.nativeSessionId,
                turnId: failure.nativeTurnId,
              }
            throw new Error(
              `Real CLI Run is ${failure.status}; code=${failure.failureKind ?? 'none'}; detail=${context.fixture.redactDiagnostic(failure.failureMessage ?? 'unavailable').slice(0, 2000)}`,
            )
          }
          return (
            rows.length === count &&
            rows.every(
              (row) =>
                row.status === 'completed' ||
                (previousFailures.includes(row.id) &&
                  ['failed', 'interrupted'].includes(row.status)),
            )
          )
        },
        { timeout: 300_000, intervals: [250, 500, 1000] },
      )
      .toBe(true)
  } catch (error) {
    if (!failedNative) throw error
    // Query only the failed fixture's last terminal metadata before teardown removes it.
    // This creates no model input and cannot change the original completion observation.
    let detail = 'Native terminal metadata unavailable'
    const native = await context.fixture.openCodexClient().catch(() => undefined)
    if (native) {
      try {
        const reply = await native.request<{
          data: Array<{ id: string; status: string; error?: { message?: string } | null }>
        }>('thread/turns/list', {
          threadId: failedNative.sessionId,
          itemsView: 'notLoaded',
          limit: 1,
          sortDirection: 'desc',
        })
        const turn = reply.result?.data?.[0]
        if (turn && (!failedNative.turnId || turn.id === failedNative.turnId))
          detail = context.fixture
            .redactDiagnostic(JSON.stringify({ status: turn.status, error: turn.error?.message }))
            .slice(0, 2000)
      } catch {
        // A diagnostic failure must retain the original failed assertion.
      } finally {
        await native.close().catch(() => undefined)
      }
    }
    throw new Error(
      `${error instanceof Error ? error.message : 'Real completion failed'}; ${detail}`,
      { cause: error },
    )
  } finally {
    database.close()
  }
  return readRealConversation(context, sessionId)
}

export async function restartRealWorkspace(context: RealWorkspace): Promise<void> {
  await quitPact(context.app)
  context.app = await context.fixture.launch()
  context.page = await context.app.firstWindow()
  await waitForWindowsRuntimeReady(
    context.page,
    context.fixture,
    context.strictInitialReadiness ? { strictInitialReadiness: true } : {},
  )
  await waitForAgentsReady(
    context.page,
    context.readyAgents ?? context.activePair ?? ['codex', 'claude'],
  )
  await selectRealSession(context, context.sessionId)
}

export async function closeRealWorkspace(
  context: Pick<RealWorkspace, 'app' | 'fixture'>,
): Promise<void> {
  let quitFailed = false
  try {
    await quitPact(context.app, undefined, context.fixture.appJobDiagnostic)
  } catch (error) {
    quitFailed = true
    throw error
  } finally {
    try {
      await context.fixture.dispose()
    } finally {
      if (quitFailed)
        recordQuitFailure(context.app, context.fixture.appJobDiagnostic, 'after-dispose')
    }
  }
}

export function authMarker(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`
}
