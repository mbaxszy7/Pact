import { expect, type ElectronApplication, type Page } from '@playwright/test'
import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

import {
  diagnosticRecordSchema,
  LOG_FILE_SLOTS,
  LOG_SLOT_BYTES,
} from '../../../packages/contracts/src/diagnostics.js'
import {
  defaultBuiltInAdvisorRole,
  type DesktopBridge,
} from '../../../packages/contracts/src/index.js'
import { PactDatabase } from '../../../packages/persistence/src/index.js'
import {
  agentRuns,
  conversationMessages,
  incrementalTriages,
  resultDeliveries,
  roleDelegations,
  workspaceChangeSets,
  workspaceReviewEvidence,
  workspaceWriteLeases,
} from '../../../packages/persistence/src/schema/index.js'
import { quitPact } from '../native-quit.js'
import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import { test, createRuntimeFixture, type RuntimeFixture } from '../runtime-fixture.js'

const migrationsFolder = resolve(import.meta.dirname, '../../../packages/persistence/drizzle')
const timeout = 30_000
const git = promisify(execFile)
type Fact = {
  kind: string
  pid: number
  at: number
  job?: string
  child?: number
  id?: string
  threadId?: string
  turnId?: string
  action?: string
}
function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ESRCH') return false
    throw error
  }
}
async function facts(f: RuntimeFixture, kind?: string) {
  const path = join(f.directory, 'schedule.jsonl')
  const size = (await stat(path).catch(() => undefined))?.size
  if (!size) return []
  if (size > 1024 * 1024) throw Error('Fixture ledger exceeds 1 MiB')
  const text = await readFile(path, 'utf8')
  return text
    .slice(0, text.lastIndexOf('\n') + 1)
    .split('\n')
    .filter(Boolean)
    .map((line): Fact => {
      const row = JSON.parse(line)
      if (
        !Number.isSafeInteger(row.pid) ||
        row.pid <= 1 ||
        (row.child !== undefined && (!Number.isSafeInteger(row.child) || row.child <= 1)) ||
        typeof row.kind !== 'string'
      )
        throw Error('Unexpected fixture record')
      return row
    })
    .filter((row) => !kind || row.kind === kind)
}
async function release(f: RuntimeFixture, ...jobs: string[]) {
  await Promise.all(jobs.map((job) => writeFile(join(f.directory, 'release-' + job), 'ready')))
}
async function waitJob(f: RuntimeFixture, job: string) {
  await expect
    .poll(async () => (await facts(f, 'job')).some((row) => row.job === job), { timeout })
    .toBe(true)
}
async function checkout(f: RuntimeFixture, name: string) {
  const root = await f.createProjectDirectory(name)
  await writeFile(join(root, 'writer.txt'), 'original\n')
  await git('git', ['add', 'writer.txt'], { cwd: root })
  return root
}

type Session = { id: string; title: string; root: string }
function seed(
  db: PactDatabase,
  root: string,
  title: string,
  options: {
    claude?: boolean
    readOnly?: boolean
    readers?: string[]
    projectId?: string
    writer?: boolean
    fullAccess?: boolean
  } = {},
): Session {
  const id = randomUUID(),
    createdAt = new Date().toISOString(),
    projectId = options.projectId ?? randomUUID()
  if (!options.projectId)
    db.projectCatalogRepository.add({
      id: projectId,
      directoryPath: root,
      name: title + ' project',
      kind: 'git',
      createdAt,
    })
  const roles = [...(options.readers ?? []), ...(options.writer ? ['writer'] : [])].map(
    (slug, index) => ({
      id: randomUUID(),
      slug,
      isBuiltin: false,
      displayName: 'Role ' + slug,
      specialty: 'Check ' + slug,
      capability: slug === 'writer' ? ('write' as const) : ('read_only' as const),
      agentId: 'codex' as const,
      model: null,
      effort: null,
      instructions: '',
      writeScope: slug === 'writer' ? ['*'] : [],
      position: index + 1,
    }),
  )
  db.sessionRepository.create(
    { id, projectId, title, createdAt },
    {
      lead: {
        agentId: options.claude ? 'claude' : 'codex',
        model: options.claude ? null : 'gpt-fixture',
        effort: options.claude ? null : 'medium',
        ...(options.readOnly ? { capability: 'read_only' as const } : {}),
        ...(options.writer ? { permissionMode: 'auto' as const } : {}),
      },
      roles: [defaultBuiltInAdvisorRole(options.claude ? 'codex' : 'claude'), ...roles],
    },
    null,
    undefined,
    undefined,
    { titleSource: 'user' },
  )
  if (options.fullAccess) {
    db.sessionRepository.savePermission({
      sessionId: id,
      agentId: options.claude ? 'claude' : 'codex',
      mode: 'full',
      expectedRevision: db.sessionRepository.find(id)!.settingsRevision,
      confirmedFullAccess: true,
    })
  }
  return { id, title, root }
}
async function setup<T>(f: RuntimeFixture, seedData: (db: PactDatabase) => T) {
  const db = await PactDatabase.open({ filePath: f.databaseFile, migrationsFolder })
  try {
    return seedData(db)
  } finally {
    db.close()
  }
}
function seedCold(db: PactDatabase, s: Session, occupied = false) {
  const id = randomUUID(),
    userMessageId = randomUUID(),
    createdAt = new Date().toISOString()
  const role = db.sessionRepository.find(s.id)!.settings.roles.find((r) => r.slug === 'inspector')!
  db.drizzle
    .insert(conversationMessages)
    .values({
      id: userMessageId,
      sessionId: s.id,
      role: 'user',
      content: '@inspector Prior review',
      sequence: 1,
      state: 'complete',
      createdAt,
      updatedAt: createdAt,
    })
    .run()
  db.drizzle
    .insert(agentRuns)
    .values({
      id,
      sessionId: s.id,
      userMessageId,
      roleId: role.id,
      roleSlug: role.slug,
      roleCapability: 'read_only',
      agentId: 'codex',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      contextMode: 'clean_brief',
      status: occupied ? 'completed' : 'interrupted',
      attemptCount: 1,
      settingsRevision: 1,
      model: null,
      effort: null,
      dispatchPhase: occupied ? 'ended' : 'accepted',
      nativeThreadPersisted: occupied,
      nativeSessionId: occupied ? 'occupied-reader' : 'silent-cold',
      nativeTurnId: occupied ? randomUUID() : null,
      nativeOutcome: occupied ? 'completed' : null,
      nativeEffectsState: occupied ? 'settled' : 'not_dispatched',
      failureKind: occupied ? null : 'transient_transport',
      createdAt,
      updatedAt: createdAt,
    })
    .run()
  if (occupied)
    db.drizzle
      .insert(conversationMessages)
      .values({
        id: randomUUID(),
        sessionId: s.id,
        runId: id,
        agentId: 'codex',
        role: 'assistant',
        content: 'Prior inspection.',
        sequence: 2,
        state: 'complete',
        createdAt,
        updatedAt: createdAt,
      })
      .run()
  return id
}

class Journey {
  app?: ElectronApplication | undefined
  page!: Page
  db!: ReadonlyFixtureDatabase
  constructor(readonly f: RuntimeFixture) {}
  async launch() {
    this.app = await this.f.launch()
    this.page = await this.app.firstWindow()
    this.db = ReadonlyFixtureDatabase.open(this.f)
    await expect(this.page.getByRole('button', { name: 'Add project', exact: true })).toBeVisible({
      timeout,
    })
  }
  async quit() {
    if (!this.app) return
    this.db?.close()
    await quitPact(this.app, this.page)
    this.app = undefined
    const records = await facts(this.f)
    const pids = new Set(records.flatMap((r) => (r.child ? [r.pid, r.child] : [r.pid])))
    await expect.poll(() => [...pids].filter(alive), { timeout: 12000 }).toEqual([])
  }
  async select(s: Session) {
    await this.page.getByRole('button', { name: s.title, exact: true }).click({ timeout })
    await expect(this.page.getByRole('heading', { name: s.title, exact: true })).toBeVisible({
      timeout,
    })
  }
  async send(text: string) {
    const composer = this.page.getByRole('combobox', { name: 'Message', exact: true })
    const send = this.page.getByRole('button', { name: 'Send message', exact: true })
    const expected = text.replace(/^\/(plan|review)(?=\s|$)/u, 'pact:$1')
    await expect(composer).toBeEnabled({ timeout })
    await composer.fill(text)
    // Session hydration can replace the draft. Retry preparation only, never submission.
    await expect(async () => {
      if ((await composer.textContent()) !== expected) await composer.fill(text)
      await expect(send).toBeEnabled({ timeout: 250 })
      expect(await composer.textContent()).toBe(expected)
    }).toPass({ timeout, intervals: [50, 100, 200] })
    await composer.press('Enter')
  }
  async readFile(s: Session, path: string) {
    const result = await this.page.evaluate(
      async (input) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        return bridge.readProjectFile(input)
      },
      { sessionId: s.id, path },
    )
    if (!result.ok) throw Error(result.error.message)
    return result.value
  }
  async reply(text: string) {
    await expect(
      this.page.locator('article[data-pact-speaker]').filter({ hasText: text }).last(),
    ).toBeVisible({ timeout })
  }
  tasks(s: Session) {
    return this.db.drizzle
      .select()
      .from(roleDelegations)
      .limit(96)
      .all()
      .filter((d) => d.sessionId === s.id)
  }
  runs(s: Session) {
    return this.db.drizzle
      .select()
      .from(agentRuns)
      .limit(128)
      .all()
      .filter((r) => r.sessionId === s.id)
  }
  leases() {
    return this.db.drizzle.select().from(workspaceWriteLeases).limit(16).all()
  }
  async expectActive(count: number) {
    await expect
      .poll(
        async () =>
          this.page.evaluate(async () => {
            const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
            const health = await bridge.getRuntimeHealth()
            return health.ok ? health.value.conversation?.activeExecutions : undefined
          }),
        { timeout },
      )
      .toBe(count)
  }
}
async function journey(run: (j: Journey, f: RuntimeFixture) => Promise<void>) {
  test.setTimeout(180_000)
  const f = await createRuntimeFixture({
    mode: 'deterministic',
    codexAppServer: 'scheduling',
    claudeConversation: 'scheduling',
  })
  const j = new Journey(f)
  try {
    await run(j, f)
  } finally {
    try {
      await j.quit()
    } finally {
      await f.dispose()
    }
  }
}

test('E2E-1 | eight automatic operations leave room for a fifth composer and preempt cold inspection', async () => {
  await journey(async (j, f) => {
    const roots: string[] = []
    for (const name of ['one', 'two', 'three', 'four', 'five']) {
      // oxlint-disable-next-line no-await-in-loop -- Keep setup within the fixture's pending-operation limit.
      roots.push(await checkout(f, name))
    }
    const alias = join(f.directory, 'first-link')
    await symlink(roots[0]!, alias, process.platform === 'win32' ? 'junction' : 'dir')
    // Exercise native directory selection so Pact canonicalizes the alias before recording.
    await j.launch()
    await j.app!.evaluate(
      ({ dialog }, path) => {
        Reflect.set(dialog, 'showOpenDialog', async () => ({ canceled: false, filePaths: [path] }))
      },
      process.platform === 'darwin' ? alias.replace(/^\/private\/var\//u, '/var/') : alias,
    )
    await j.page.getByRole('button', { name: 'Add project', exact: true }).click()
    const catalog = () =>
      j.page.evaluate(async () => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const result = await bridge.getProjectCatalog()
        return result.ok ? result.value.projects[0] : undefined
      })
    await expect.poll(async () => (await catalog())?.directoryPath).toBe(roots[0])
    const projectId = (await catalog())!.id
    await j.quit()
    const { busy, fifth, cold } = await setup(f, (db) => {
      const fifthSession = seed(db, roots[4]!, 'Fifth foreground', { readers: ['inspector'] })
      const coldRun = seedCold(db, fifthSession)
      const active = roots
        .slice(0, 4)
        .map((root, i) =>
          seed(
            db,
            root,
            'Busy ' + i,
            i < 2
              ? { readers: ['red', 'blue', 'green'], ...(i === 0 ? { projectId } : {}) }
              : { writer: true },
          ),
        )
      return { busy: active, fifth: fifthSession, cold: coldRun }
    })
    await j.launch()
    for (const [i, s] of busy.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- Foreground selection is serial, workers stay live.
      await j.select(s)
      // oxlint-disable-next-line no-await-in-loop -- One real composer at a time.
      await j.send(i < 2 ? '[pact-test:fan:red,blue,green]' : '[pact-test:edit:edit' + i + ']')
      // oxlint-disable-next-line no-await-in-loop -- Wait for each delegation to reach its native process.
      await expect
        .poll(() => j.tasks(s).filter((d) => d.status === 'running').length, { timeout })
        .toBe(i < 2 ? 3 : 1)
    }
    await expect.poll(async () => (await facts(f, 'job')).length, { timeout }).toBe(8)
    expect(j.leases()).toHaveLength(2)
    await j.expectActive(8)
    expect(await j.readFile(busy[0]!, 'writer.txt')).toMatchObject({
      relativePath: 'writer.txt',
      content: 'original\n',
    })
    await j.select(fifth)
    await j.send('[pact-test:answer:fifth]')
    await j.reply('Foreground reply fifth')
    expect(busy.flatMap((s) => j.tasks(s)).filter((t) => t.status === 'running')).toHaveLength(8)
    await expect(j.page.locator('[data-pact-queue-bar]')).toHaveCount(0)
    await expect(j.page.getByText(/All 12 Agent operation slots are busy/)).toHaveCount(0)
    // A cold probe itself consumes a background slot. Free one, then verify real preemption.
    await j.select(busy[2]!)
    await release(f, 'edit2')
    await j.reply('Joined reports:')
    await j.app!.evaluate(({ Menu }) => {
      const entry = Menu.getApplicationMenu()
        ?.items.find((i) => i.label === 'Diagnostics')
        ?.submenu?.items.find((i) => i.label === 'Debug logging (30 minutes)')
      if (!entry) throw Error('Diagnostic controls unavailable')
      if (!entry.checked)
        entry.click(entry, undefined, {
          shiftKey: false,
          altKey: false,
          ctrlKey: false,
          metaKey: false,
          triggeredByAccelerator: false,
        })
    })
    await expect
      .poll(
        () =>
          j.page.evaluate(async () => {
            const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
            return ((await bridge.getDiagnosticStatus?.())?.debugUntil ?? 0) > Date.now()
          }),
        { timeout },
      )
      .toBe(true)
    const revision = await j.page.evaluate(async (sessionId) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const drafts = await bridge.getConversation({ scope: 'drafts', sessionId })
      if (!drafts.ok || drafts.value.scope !== 'drafts') throw Error('Drafts unavailable')
      return drafts.value.commentsRevision
    }, fifth.id)
    const probes = (await facts(f, 'probe')).length
    await j.select(fifth)
    await expect
      .poll(async () => (await facts(f, 'probe')).length, { timeout, intervals: [20, 40, 80] })
      .toBeGreaterThan(probes)
    // Same-session Send cancels silent checks even below global capacity. Dispatch
    // directly after the native read starts, inside the two-second probe deadline.
    const probe = (await facts(f, 'probe'))[probes]!
    const sent = await j.page.evaluate(
      async (input) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        return bridge.sendConversationMessage(input)
      },
      {
        sessionId: fifth.id,
        clientMessageId: randomUUID(),
        content: '[pact-test:answer:preempt]',
        commentIds: [],
        expectedCommentsRevision: revision,
      },
    )
    expect(sent.ok).toBe(true)
    await j.reply('Foreground reply preempt')
    await expect
      .poll(
        async () => {
          // The alias setup launched Pact once already. Each launch rotates to a free slot.
          for (let index = 0; index < LOG_FILE_SLOTS; index++) {
            const file = join(f.directory, 'logs/development', 'pact-' + index + '.jsonl')
            // oxlint-disable-next-line no-await-in-loop -- Read at most one bounded log at a time.
            const info = await stat(file).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error
            })
            if (!info || info.mtimeMs < probe.at) continue
            if (info.size > LOG_SLOT_BYTES) throw Error('Unexpected diagnostic log size')
            // oxlint-disable-next-line no-await-in-loop -- Stop at the first matching receipt.
            const log = await readFile(file, 'utf8')
            for (const line of log.slice(0, log.lastIndexOf('\n') + 1).split('\n')) {
              if (!line.includes(cold)) continue
              const event = JSON.parse(line)
              if (
                event.operation === 'native_check' &&
                event.runId === cold &&
                event.sessionId === fifth.id &&
                Date.parse(event.timestamp) >= probe.at &&
                event.nativeCheckOutcome === 'preempted'
              )
                return true
            }
          }
          return false
        },
        { timeout },
      )
      .toBe(true)
    expect(
      j.runs(fifth).filter((r) => r.roleId === 'lead' && r.status === 'completed'),
    ).toHaveLength(2)
    await release(f, 'edit3', 'red', 'blue', 'green')
    await j.expectActive(0)
  })
})

test('E2E-2 | Lead task control during parallel work and one root-authenticated source delivery', async () => {
  await journey(async (j, f) => {
    const root = await checkout(f, 'control')
    const s = await setup(f, (db) =>
      seed(db, root, 'Control readers', { readers: ['survivor', 'redundant'] }),
    )
    await j.launch()
    await j.select(s)
    await j.send('[pact-test:fan:survivor,redundant]')
    await Promise.all(['survivor', 'redundant'].map((job) => waitJob(f, job)))
    const card = j.page.locator('[data-pact-fanout-card]').first()
    await expect(card).toBeVisible({ timeout })
    const cancelled = j.tasks(s).find((d) => d.targetRoleSlug === 'redundant')!
    const unknown = await j.page.evaluateHandle(() => {
      const attr = 'data-pact-background-strip'
      const selector = '[data-pact-background-strip="unknown"]'
      let hits = document.querySelectorAll(selector).length
      const observer = new MutationObserver((records) => {
        for (const record of records) {
          if (
            record.type === 'attributes' &&
            (record.oldValue === 'unknown' ||
              (record.target instanceof Element && record.target.matches(selector)))
          )
            hits++
          for (const node of record.addedNodes)
            if (node instanceof Element && (node.matches(selector) || node.querySelector(selector)))
              hits++
        }
      })
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributeFilter: [attr],
        attributeOldValue: true,
      })
      return () => {
        observer.disconnect()
        return hits
      }
    })
    try {
      await j.send('[pact-test:cancel:redundant]')
      await expect
        .poll(async () => (await facts(f, 'interrupt')).some((r) => r.job === 'redundant'), {
          timeout,
        })
        .toBe(true)
      expect(j.runs(s).find((r) => r.id === cancelled.specialistRunId)).toMatchObject({
        status: 'interrupted',
        nativeEffectsState: 'pending',
      })
      await j.page.evaluate(
        () =>
          new Promise<void>((done) =>
            requestAnimationFrame(() => requestAnimationFrame(() => done())),
          ),
      )
    } finally {
      await release(f, 'exit-redundant')
    }
    await j.reply('Cancellation requested for redundant')
    await expect(j.page.locator('[data-pact-queue-bar]')).toHaveCount(0)
    expect(await facts(f, 'cancel')).toMatchObject([
      { id: cancelled.id, count: 2, status: 'cancelling' },
    ])
    await expect(card.locator('[data-pact-fanout-role="redundant"]')).toContainText(
      'Cancelled by Lead · Scope narrowed',
      { timeout },
    )
    expect(j.tasks(s).find((d) => d.targetRoleSlug === 'survivor')?.status).toBe('running')
    expect(j.tasks(s).find((d) => d.id === cancelled.id)?.declineCode).toBe('lead_cancelled')
    await expect
      .poll(() => j.runs(s).find((r) => r.id === cancelled.specialistRunId)?.nativeEffectsState, {
        timeout,
      })
      .toBe('settled')
    await j.expectActive(1)
    expect(await unknown.evaluate((finish) => finish())).toBe(0)
    await unknown.dispose()
    await release(f, 'survivor')
    await j.reply('Joined reports:')
    await expect(card).toHaveAttribute('data-pact-fanout-state', 'settled', { timeout })
    await j.expectActive(0)
    const final = j.runs(s).filter((r) => r.runPurpose === 'delegation_synthesis')
    expect(final).toHaveLength(1)
    const reports = j.db.drizzle.select().from(resultDeliveries).limit(8).all()
    expect(reports.filter((d) => d.leadDeliveryState === 'accepted')).toMatchObject([
      {
        taskId: j.tasks(s).find((d) => d.targetRoleSlug === 'survivor')!.id,
        deliveryRunId: final[0]!.id,
      },
    ])
    expect(await facts(f, 'synthesis')).toMatchObject([{ read: true, hits: 1 }])
    const messages = j.db.drizzle
      .select()
      .from(conversationMessages)
      .limit(32)
      .all()
      .filter((m) => m.isVisible && m.role === 'assistant')
    expect(messages.filter((m) => m.content.includes('UNIQUE-SURVIVOR'))).toHaveLength(1)
    expect(messages.filter((m) => m.content.includes('Joined reports:'))).toHaveLength(1)
  })
})

test('E2E-3 | background effect gates writer start and cancelled edits retain the lease until physical exit and Undo', async () => {
  await journey(async (j, f) => {
    const a = await checkout(f, 'background'),
      b = await checkout(f, 'observation')
    const { mutable, observer } = await setup(f, (db) => ({
      mutable: seed(db, a, 'Mutable background', { writer: true, claude: true }),
      observer: seed(db, b, 'Observer background', { writer: true, claude: true, readOnly: true }),
    }))
    await j.launch()
    await j.select(mutable)
    await j.send('[pact-test:background:editwaiting]')
    await expect(j.page.getByText('Waiting to edit', { exact: true }).first()).toBeVisible({
      timeout,
    })
    const waiting = j.tasks(mutable)[0]!
    expect(waiting).toMatchObject({ waitingForWriteLease: true, specialistRunId: null })
    expect(j.runs(mutable)).toMatchObject([
      { nativeEffectsState: 'pending', turnWriteAccess: 'write' },
    ])
    expect(await readFile(join(a, 'writer.txt'), 'utf8')).toBe('original\n')
    await release(f, 'bg-editwaiting')
    await waitJob(f, 'editwaiting')
    await expect
      .poll(() => readFile(join(a, 'writer.txt'), 'utf8'), { timeout })
      .toBe('partial edit\n')
    await release(f, 'editwaiting')
    await j.reply('Joined reports:')
    await j.select(observer)
    await j.send('[pact-test:background:editcancel]')
    await waitJob(f, 'editcancel')
    await expect
      .poll(() => readFile(join(b, 'writer.txt'), 'utf8'), { timeout })
      .toBe('partial edit\n')
    const task = j.tasks(observer)[0]!,
      runId = task.specialistRunId!
    expect(j.db.conversationRepository.findRun(task.parentRunId)).toMatchObject({
      nativeEffectsState: 'pending',
      turnWriteAccess: 'read_only',
    })
    const child = (await facts(f, 'worker')).find((r) => r.job === 'editcancel')!.child!
    expect(alive(child)).toBe(true)
    const stop = j.page.evaluate(
      async (input) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        return (await bridge.stopConversation(input)).ok
      },
      { sessionId: observer.id, runId },
    )
    try {
      await expect
        .poll(async () => (await facts(f, 'interrupt')).some((r) => r.job === 'editcancel'), {
          timeout,
          intervals: [20, 40],
        })
        .toBe(true)
      expect(alive(child)).toBe(true)
      expect(j.leases().find((l) => l.runId === runId)).toMatchObject({ recording: true })
    } finally {
      await release(f, 'exit-editcancel')
    }
    expect(await stop).toBe(true)
    await expect.poll(() => alive(child), { timeout }).toBe(false)
    const change = () =>
      j.db.drizzle
        .select()
        .from(workspaceChangeSets)
        .limit(16)
        .all()
        .find((row) => row.runId === runId)
    await expect
      .poll(change, { timeout })
      .toMatchObject({ state: 'ready', fileCount: 1, undoUnavailableReason: null })
    await expect.poll(() => j.leases().some((l) => l.runId === runId), { timeout }).toBe(false)
    expect(j.tasks(observer)[0]?.status).toBe('cancelled')
    await release(f, 'bg-editcancel')
    await expect
      .poll(() => j.db.conversationRepository.findRun(task.parentRunId)?.nativeEffectsState, {
        timeout,
      })
      .toBe('settled')
    expect(await readFile(join(b, 'writer.txt'), 'utf8')).toBe('partial edit\n')
    const undo = await j.page.evaluate(async (changeSetId) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      return bridge.undoWorkspaceChanges({ changeSetId })
    }, change()!.id)
    expect(undo.ok).toBe(true)
    expect(await readFile(join(b, 'writer.txt'), 'utf8')).toBe('original\n')
    expect(change()?.state).toBe('undone')
  })
})

function seedPriorWriter(db: PactDatabase, s: Session) {
  const repo = db.conversationRepository
  const writer = db.sessionRepository.find(s.id)!.settings.roles.find((r) => r.slug === 'writer')!
  const prior = repo.beginRun({
    sessionId: s.id,
    clientMessageId: randomUUID(),
    content: 'Prior work',
    agentId: 'codex',
    roleId: writer.id,
    roleSlug: writer.slug,
    roleDisplayName: writer.displayName,
    roleCapability: 'write',
    turnWriteAccess: 'write',
    rolePersistence: 'persistent',
    settingsRevision: 1,
    model: null,
    effort: null,
    commentIds: [],
    expectedCommentsRevision: 0,
  }).run
  const id = 'dead-owner'
  repo.applyEvent(s.id, prior.id, {
    type: 'session.started',
    agentId: 'codex',
    nativeSessionId: id,
  })
  repo.recordDispatch(prior.id, 'accepted', id, randomUUID())
  repo.recordNativeEffects(prior.id, 'pending')
  db.drizzle
    .insert(workspaceWriteLeases)
    .values({
      token: randomUUID(),
      sessionId: s.id,
      runId: prior.id,
      checkoutId: createHash('sha256').update(s.root).digest('hex'),
      canonicalRoot: s.root,
      gitCommonDir: join(s.root, '.git'),
      recording: false,
      createdAt: new Date().toISOString(),
    })
    .run()
  repo.recoverInterruptedRuns()
  repo.setContinuation(s.id, 'codex', 'recovery_required', 'unknown', 1, undefined, writer.id)
  return prior.id
}

test('E2E-4 | sibling scopes edit concurrently with overlap Undo guard, same-session writers serialize/cancel/promote, unknown predecessor requires one-time authorization', async () => {
  await journey(async (j, f) => {
    const root = await checkout(f, 'monorepo'),
      riskRoot = await checkout(f, 'prior')
    const roots = ['a', 'b'].map((key) => join(root, 'packages', key))
    await Promise.all(
      roots.map(async (path) => {
        await mkdir(path, { recursive: true })
        await writeFile(join(path, 'writer.txt'), 'original\n')
      }),
    )
    await git('git', ['add', 'packages'], { cwd: root })
    const { a, b, risk, sibling, prior } = await setup(f, (db) => {
      const first = seed(db, roots[0]!, 'Package A', { writer: true }),
        second = seed(db, roots[1]!, 'Package B', { writer: true })
      const guarded = seed(db, riskRoot, 'Prior writer', { writer: true, claude: true })
      const peer = seed(db, riskRoot, 'Same checkout', {
        projectId: db.sessionRepository.find(guarded.id)!.projectId,
      })
      return {
        a: first,
        b: second,
        risk: guarded,
        sibling: peer,
        prior: seedPriorWriter(db, guarded),
      }
    })
    await j.launch()
    // 1. Sibling subdirectories on the same Git checkout edit concurrently without cross-session blocking.
    await j.select(a)
    await j.send('[pact-test:edit:edita]')
    await waitJob(f, 'edita')
    const runA = j.tasks(a)[0]!.specialistRunId!
    await j.select(b)
    await j.send('[pact-test:edit:editb]')
    await waitJob(f, 'editb')
    const runB = j.tasks(b)[0]!.specialistRunId!
    expect(j.leases().filter((l) => l.sessionId === a.id || l.sessionId === b.id)).toHaveLength(2)
    expect(j.runs(b)[0]?.turnWriteAccess).toBe('write')
    // 2. Within Session B, a second write request while @writer holds Session B's lease waits, cancels, and re-queues cleanly.
    await j.send('@writer [pact-test:answer:drop-writer]')
    await expect(j.page.locator('[data-pact-queue-wait="write_lease"]')).toBeVisible({ timeout })
    await expect(j.page.getByText('Waiting to edit', { exact: true }).first()).toBeVisible()
    await j.page
      .locator('[data-pact-queue-wait="write_lease"]')
      .getByRole('button', { name: /Remove/i })
      .click()
    await expect(j.page.locator('[data-pact-queue-wait="write_lease"]')).toHaveCount(0, { timeout })
    await j.send('@writer [pact-test:answer:queued-writer]')
    await expect(j.page.locator('[data-pact-queue-wait="write_lease"]')).toBeVisible({ timeout })
    await release(f, 'edita', 'editb')
    await j.reply('Foreground reply queued-writer')
    await expect
      .poll(
        () =>
          j.db.drizzle
            .select()
            .from(workspaceChangeSets)
            .limit(20)
            .all()
            .filter(
              (c) =>
                [runA, runB].includes(c.runId) &&
                c.state === 'mixed' &&
                c.effectsUncertain &&
                c.undoUnavailableReason?.startsWith('Another Session or Run overlapped'),
            ).length,
        { timeout },
      )
      .toBe(2)
    expect(
      (await facts(f, 'job')).map((r) => r.job ?? '').toSorted((x, y) => x.localeCompare(y)),
    ).toEqual(['edita', 'editb'])
    expect(j.leases().some((l) => l.runId === prior)).toBe(false)
    await j.select(sibling)
    await j.send('[pact-test:answer:sibling]')
    await j.reply('Foreground reply sibling')
    await j.expectActive(0)
    expect(j.runs(sibling).find((r) => r.roleId === 'lead')?.turnWriteAccess).toBe('write')
    await j.select(risk)
    await j.send('[pact-test:answer:prior]')
    await j.reply('Foreground reply prior')
    await j.expectActive(0)
    expect(j.runs(risk).find((r) => r.roleId === 'lead')?.turnWriteAccess).toBe('write')
    await j.send('[pact-test:edit:editrisk]')
    const bar = j.page.locator('[data-pact-delegation-bar="unconfirmed_prior_write"]')
    await expect(bar).toBeVisible({ timeout })
    expect(j.tasks(risk)[0]?.specialistRunId).toBeNull()
    expect(j.db.conversationRepository.findRun(prior)?.nativeEffectsState).toBe('unknown')
    await expect(bar.getByRole('button', { name: /in session/i })).toHaveCount(0)
    await bar.getByRole('button', { name: 'Continue once', exact: true }).click()
    await waitJob(f, 'editrisk')
    expect(j.leases().find((l) => l.sessionId === risk.id)).toMatchObject({
      runId: j.tasks(risk)[0]!.specialistRunId,
      recording: true,
    })
    expect(j.db.conversationRepository.findRun(prior)?.nativeEffectsState).toBe('unknown')
    await release(f, 'editrisk')
    await j.reply('Joined reports:')
    expect((await facts(f, 'job')).filter((r) => r.job === 'editrisk')).toHaveLength(1)
  })
})

async function review(page: Page, sessionId: string) {
  return page.evaluate(async (id) => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    const result = await bridge.getConversation({ scope: 'collaboration', sessionId: id })
    if (!result.ok || result.value.scope !== 'collaboration') throw Error('Review is unavailable')
    return result.value.view.task
  }, sessionId)
}
test('E2E-5 | staggered triage is invisible in chat, colon-path drift reaches synthesis and vetoes stale review', async () => {
  const targetName = process.platform === 'win32' ? 'file-notes.ts' : 'file:notes.ts'
  await journey(async (j, f) => {
    const root = await checkout(f, 'freshness'),
      file = join(root, targetName)
    await writeFile(file, 'export const changed = false\n')
    await git('git', ['add', targetName], { cwd: root })
    const { batch, formal } = await setup(f, (db) => {
      const projectId = randomUUID()
      db.projectCatalogRepository.add({
        id: projectId,
        name: 'Freshness',
        directoryPath: root,
        kind: 'git',
        createdAt: new Date().toISOString(),
      })
      return {
        batch: seed(db, root, 'Staggered inspection', {
          readers: ['early', 'middle', 'late', 'last'],
          projectId,
        }),
        formal: seed(db, root, 'Formal review', { claude: true, projectId }),
      }
    })
    await j.launch()
    await j.select(batch)
    expect(await j.readFile(batch, `./${targetName}`)).toMatchObject({
      relativePath: targetName,
      anchorPath: targetName,
    })
    await j.send('[pact-test:fan:early,middle,late,last]')
    await expect(j.page.locator('[data-pact-fanout-card]')).toBeVisible({ timeout })
    await Promise.all(['early', 'middle', 'late', 'last'].map((name) => waitJob(f, name)))
    const attempts = () =>
      j.db.drizzle
        .select()
        .from(incrementalTriages)
        .limit(8)
        .all()
        .filter((row) => row.sessionId === batch.id)
    const visible = () => j.page.locator('article[data-pact-speaker="codex"]').count()
    const baseline = await visible()
    const footer = j.page.locator('[data-pact-fanout-incremental="waiting"]')
    const firstAt = Date.now()
    await release(f, 'early')
    await expect(footer).toContainText('Reviewed 1/4', { timeout })
    expect(attempts()[0]!.startedMs - firstAt).toBeGreaterThanOrEqual(350)
    await release(f, 'middle')
    await expect(footer).toContainText('Reviewed 2/4', { timeout })
    expect(attempts()).toHaveLength(2)
    expect(Math.abs(attempts()[1]!.startedMs - attempts()[0]!.startedMs)).toBeGreaterThanOrEqual(
      3000,
    )
    expect(await visible()).toBe(baseline)
    await expect(j.page.getByText('Checking the remaining reports.', { exact: false })).toHaveCount(
      1,
    )
    await j.send('[pact-test:modify]')
    await j.reply('Updated colon file.')
    await expect.poll(() => j.leases().length, { timeout }).toBe(0)
    expect(await readFile(file, 'utf8')).toContain('true')
    await release(f, 'late')
    await expect
      .poll(() => j.tasks(batch).filter((t) => t.status === 'completed').length, { timeout })
      .toBe(3)
    await release(f, 'last')
    await j.reply('Joined reports:')
    await j.expectActive(0)
    expect(await facts(f, 'analysis')).toHaveLength(2)
    const analyses = j.runs(batch).filter((r) => r.runPurpose === 'incremental_triage')
    expect(analyses).toHaveLength(2)
    expect(
      analyses.every(
        (r) => r.rolePersistence === 'ephemeral_cold' && r.turnWriteAccess === 'read_only',
      ),
    ).toBe(true)
    expect(
      j.db.drizzle
        .select()
        .from(conversationMessages)
        .limit(64)
        .all()
        .filter((m) => m.isVisible && analyses.some((r) => r.id === m.runId)),
    ).toEqual([])
    expect(j.tasks(batch).every((d) => !d.repoModifiedPathsJson)).toBe(true)
    expect(await facts(f, 'synthesis')).toMatchObject([
      {
        paths: expect.arrayContaining([targetName]),
        reports: expect.arrayContaining([
          expect.objectContaining({ duringReview: true, verified: false }),
          expect.objectContaining({ afterReview: true, verified: false }),
        ]),
      },
    ])
    await expect(footer).toHaveCount(0)
    await j.select(formal)
    await j.send(`/review Inspect ${targetName}`)
    await expect.poll(async () => (await facts(f, 'review')).length, { timeout }).toBe(1)
    const first = j.runs(formal)[0]!
    await writeFile(file, 'export const changed = 2\n')
    await release(f, 'review')
    await expect
      .poll(async () => (await review(j.page, formal.id))?.status, { timeout })
      .toBe('failed')
    const proof = (runId: string) =>
      j.db.drizzle
        .select()
        .from(workspaceReviewEvidence)
        .limit(32)
        .all()
        .find((e) => e.runId === runId)
    expect(proof(first.id)).toMatchObject({ formal: true, verified: false })
    const task = (await review(j.page, formal.id))!
    expect(task.review?.verdict).not.toBe('accepted')
    const retry = await j.page.evaluate(
      async (input) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        return bridge.actOnCollaboration({
          ...input,
          action: 'retry',
          clientMessageId: crypto.randomUUID(),
        })
      },
      { sessionId: formal.id, taskId: task.id, revision: task.revision },
    )
    expect(retry.ok).toBe(true)
    await expect
      .poll(async () => (await review(j.page, formal.id))?.review?.verdict, { timeout })
      .toBe('accepted')
    const current = (await review(j.page, formal.id))!
    expect(current.review?.runId).not.toBe(first.id)
    expect(proof(current.review!.runId)).toMatchObject({ formal: true, verified: true })
  })
})

test('E2E-6 | occupied cold retry, restart without replay, native fork while triage drains and 64 KiB HTML flush', async () => {
  await journey(async (j, f) => {
    const retryRoot = await checkout(f, 'retry'),
      restartRoot = await checkout(f, 'restart'),
      forkRoot = await checkout(f, 'dialogue')
    const { retry, prior, restart, source } = await setup(f, (db) => {
      const resumed = seed(db, retryRoot, 'Clean review', { claude: true, readers: ['inspector'] })
      return {
        retry: resumed,
        prior: seedCold(db, resumed, true),
        restart: seed(db, restartRoot, 'Restart batch', { readers: ['finished', 'pending'] }),
        source: seed(db, forkRoot, 'Dialogue source', { readers: ['inspect', 'audit'] }),
      }
    })
    await j.launch()
    await j.select(retry)
    const attempt = await j.page.evaluate(
      async ({ sessionId, resumeFromRunId }) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const page = await bridge.getConversation({ scope: 'drafts', sessionId })
        if (!page.ok || page.value.scope !== 'drafts') throw Error('Drafts unavailable')
        return bridge.sendConversationMessage({
          sessionId,
          clientMessageId: crypto.randomUUID(),
          content: '@inspector [pact-test:answer:fresh]',
          route: { type: 'agent', agentId: 'codex' },
          resumeFromRunId,
          commentIds: [],
          expectedCommentsRevision: page.value.commentsRevision,
          freezeDrafts: false,
        })
      },
      { sessionId: retry.id, resumeFromRunId: prior },
    )
    expect(attempt.ok).toBe(true)
    await j.reply('Foreground reply fresh')
    await expect(j.page.getByText('Continued in a new thread', { exact: false })).toBeVisible({
      timeout,
    })
    expect(await facts(f, 'occupied')).toHaveLength(1)
    const fresh = j.runs(retry).filter((r) => r.id !== prior)
    expect(fresh).toMatchObject([
      { rolePersistence: 'ephemeral_cold', status: 'completed', resumeFromRunId: null },
    ])
    expect(fresh[0]!.nativeSessionId).toBeTruthy()
    expect(fresh[0]!.nativeSessionId).not.toBe('occupied-reader')
    expect((await facts(f, 'turn')).filter((r) => r.id === fresh[0]!.id)).toHaveLength(1)
    await j.select(restart)
    await j.send('[pact-test:fan:finished,pending]')
    await Promise.all([waitJob(f, 'finished'), waitJob(f, 'pending')])
    await release(f, 'finished')
    await expect(j.page.locator('[data-pact-fanout-incremental="waiting"]')).toBeVisible({
      timeout,
    })
    const priorTasks = j.tasks(restart)
    expect(priorTasks.map((t) => t.status).toSorted()).toEqual(['completed', 'running'])
    await j.quit()
    await j.launch()
    await j.select(restart)
    await j.expectActive(0)
    expect(
      j
        .tasks(restart)
        .map((t) => t.id)
        .toSorted(),
    ).toEqual(priorTasks.map((t) => t.id).toSorted())
    expect(j.runs(restart).filter((r) => r.runPurpose === 'delegated_specialist')).toHaveLength(2)
    expect((await facts(f, 'job')).map((r) => r.job ?? '').toSorted()).toEqual([
      'finished',
      'pending',
    ])
    await j.select(source)
    await release(f, 'hold-analysis')
    await j.send('[pact-test:fan:inspect,audit]')
    await Promise.all([waitJob(f, 'inspect'), waitJob(f, 'audit')])
    await release(f, 'inspect')
    const triage = () =>
      j.db.drizzle
        .select()
        .from(incrementalTriages)
        .limit(8)
        .all()
        .find((t) => t.sessionId === source.id)
    await expect.poll(async () => (await facts(f, 'analysis')).length, { timeout }).toBe(2)
    const analysis = triage()!
    expect(analysis.phase).toBe('analyzing')
    const actor = (await facts(f, 'turn')).find((turn) => turn.id === analysis.id)!
    expect(alive(actor.pid)).toBe(true)
    await release(f, 'audit')
    await expect
      .poll(
        () =>
          j
            .runs(source)
            .some((r) => r.runPurpose === 'delegation_synthesis' && r.status === 'completed'),
        { timeout, intervals: [20, 50] },
      )
      .toBe(true)
    const message = j.db.drizzle
      .select()
      .from(conversationMessages)
      .limit(64)
      .all()
      .find(
        (m) =>
          m.sessionId === source.id &&
          m.role === 'assistant' &&
          m.content.startsWith('Joined reports:'),
      )!
    try {
      await expect
        .poll(
          async () =>
            j.page.evaluate(
              async (args) => {
                const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
                const result = await bridge.forkSession({ action: 'prepare', ...args })
                return result.ok ? result.value.kind : result.error.code
              },
              { sourceSessionId: source.id, messageId: message.id },
            ),
          { timeout: 5000, intervals: [25, 50, 100] },
        )
        .toBe('prepared')
      // The decision has lost authority. Check the exact draining process, not a UI phase.
      expect(await facts(f, 'interrupt')).toContainEqual(
        expect.objectContaining({ pid: actor.pid, job: 'analysis' }),
      )
      expect(alive(actor.pid)).toBe(true)
    } finally {
      await release(f, 'analysis')
    }
    await expect.poll(() => alive(actor.pid), { timeout }).toBe(false)
    await expect.poll(triage, { timeout }).toMatchObject({ id: analysis.id, phase: 'invalidated' })
    expect(j.runs(source).filter((r) => r.runPurpose === 'incremental_triage')).toMatchObject([
      { id: analysis.id, status: 'interrupted', nativeEffectsState: 'settled' },
    ])
    const answer = j.page.locator('[data-pact-message-id="' + message.id + '"]')
    await answer.hover()
    await answer.getByRole('button', { name: 'Fork conversation from this reply' }).click()
    const dialog = j.page.getByRole('dialog')
    await dialog.getByRole('button', { name: 'Create fork', exact: true }).click({ timeout })
    await expect(dialog).toHaveCount(0, { timeout })
    const readChild = () =>
      j.page.evaluate(async (root) => {
        const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
        const catalog = await bridge.getProjectCatalog()
        if (!catalog.ok) throw Error('No projects')
        const sessions = await bridge.getSessionCatalog(
          catalog.value.projects.find((p) => p.directoryPath === root)!.id,
        )
        if (!sessions.ok) throw Error('No sessions')
        const fork = sessions.value.sessions.find((s) => s.title.endsWith('(fork)'))
        if (!fork) return undefined
        const history = await bridge.getConversation({ scope: 'messages', sessionId: fork.id })
        if (!history.ok || history.value.scope !== 'messages') throw Error('No fork history')
        return { id: fork.id, ready: history.value.header.forkOperation?.ready }
      }, source.root)
    await expect.poll(async () => (await readChild())?.ready, { timeout }).toBe(true)
    const child = (await readChild())!
    expect(await facts(f, 'fork')).toMatchObject([
      { cut: j.runs(source).find((r) => r.id === message.runId)!.nativeTurnId },
    ])
    const copied = j.db.drizzle
      .select()
      .from(agentRuns)
      .limit(128)
      .all()
      .filter((r) => r.sessionId === child.id)
    const dialogue = (id: string) =>
      j.db.drizzle
        .select()
        .from(conversationMessages)
        .limit(64)
        .all()
        .filter((row) => row.sessionId === id && row.isVisible && row.role !== 'system')
        .toSorted((left, right) => left.sequence - right.sequence)
        .map((row) => [row.role, row.content])
    expect(dialogue(child.id)).toEqual(dialogue(source.id))
    expect(copied.some((r) => r.forkSourceRunId === message.runId)).toBe(true)
    expect(copied.some((r) => r.runPurpose === 'incremental_triage')).toBe(false)
    expect(
      j.db.drizzle
        .select()
        .from(incrementalTriages)
        .limit(8)
        .all()
        .some((t) => t.sessionId === child.id),
    ).toBe(false)
    await j.select(source)
    await j.send('[pact-test:html]')
    const preview = j.page.frameLocator('[data-pact-html-sandbox] iframe').locator('#payload')
    await expect(preview.locator('b')).toHaveText('FLUSHED', { timeout })
    expect((await preview.textContent())?.length).toBe(64 * 1024)
    const disk = await readFile(join(source.root, 'preview.html'), 'utf8')
    expect(Buffer.byteLength(disk)).toBeGreaterThan(64 * 1024)
    const filePreview = await j.readFile(source, 'preview.html')
    expect(filePreview.content).toBe(disk)
    expect(
      j
        .tasks(restart)
        .map((t) => t.specialistRunId)
        .toSorted((a, b) => String(a).localeCompare(String(b))),
    ).toEqual(
      priorTasks
        .map((t) => t.specialistRunId)
        .toSorted((a, b) => String(a).localeCompare(String(b))),
    )
    expect(
      (await facts(f, 'job')).filter((r) => r.job === 'finished' || r.job === 'pending'),
    ).toHaveLength(2)
    await j.quit()
    const observer = ReadonlyFixtureDatabase.open(f)
    try {
      const html = observer.drizzle
        .select()
        .from(conversationMessages)
        .limit(64)
        .all()
        .filter((m) => m.sessionId === source.id && m.content.includes('FLUSHED'))
      expect(html).toHaveLength(1)
      expect(html[0]!.state).toBe('complete')
      expect(html[0]!.content).toContain(disk)
      expect(Buffer.byteLength(html[0]!.content)).toBeGreaterThanOrEqual(65536)
    } finally {
      observer.close()
    }
  })
})

test('E2E-7 | Trajectory A on_result early delivery, Partial outcomeReason UI, SpecialistDetailPanel reason strip, and zero cold-drain composer warning (M1-M6)', async () => {
  await journey(async (j, f) => {
    const root = await checkout(f, 'traj-a-m6')
    const session = await setup(f, (db) =>
      seed(db, root, 'Trajectory A Session', {
        readers: ['gate', 'partial-b', 'slow-c'],
      }),
    )
    await j.launch()
    await j.select(session)

    await j.send('[pact-test:fan-gate:gate,partial-b,slow-c]')
    await Promise.all([waitJob(f, 'gate'), waitJob(f, 'partial-b'), waitJob(f, 'slow-c')])
    const card = j.page.locator('[data-pact-fanout-card]').first()
    await expect(card).toBeVisible({ timeout })
    await expect(card.locator('[data-pact-fanout-counter]')).toHaveText('0/3', { timeout })

    // Release ONLY the on_result gating role (`gate`) while partial-b and slow-c stay running.
    await release(f, 'gate')

    // L1 wakes deterministically with ZERO triage analyses, Priority-2 Early Delivered footer shows 1/3, and composer stays quiet (M1).
    await expect.poll(async () => (await facts(f, 'synthesis')).length, { timeout }).toBe(1)
    expect(await facts(f, 'analysis')).toHaveLength(0)
    await expect(card.locator('[data-pact-fanout-counter]')).toHaveText('1/3', { timeout })
    await expect(card.locator('[data-pact-fanout-incremental="early_delivered"]')).toContainText(
      'Sent 1/3 results to Lead. 2 still running.',
      { timeout },
    )
    await expect(j.page.locator('[data-pact-session-warning]')).toHaveCount(0)

    // Release partial-b (explicit <pact_outcome status="partial" reason="..." />) while slow-c stays running.
    await release(f, 'partial-b')
    await expect(card.locator('[data-pact-fanout-counter]')).toHaveText('2/3', { timeout })
    await expect(card.locator('[data-pact-fanout-segment="warning"]')).toBeVisible({ timeout })
    await expect(card).toContainText('Checked half before budget limit', { timeout })

    // Clicking partial-b opens SpecialistDetailPanel with Partial badge + compact semantic reason strip.
    await card.locator('[data-pact-fanout-role="partial-b"] button').first().click()
    await expect(j.page.locator('[data-pact-specialist-outcome="partial"]')).toBeVisible({
      timeout,
    })
    await expect(j.page.locator('[data-pact-specialist-reason-strip="partial"]')).toContainText(
      'Checked half before budget limit',
      { timeout },
    )

    // Release slow-c -> L2 wakes and delivers ONLY [partial-b, slow-c] (at-most-once!), footer hides, 3/3 settled!
    await release(f, 'slow-c')
    await expect.poll(async () => (await facts(f, 'synthesis')).length, { timeout }).toBe(2)
    const syntheses = await facts(f, 'synthesis')
    expect(syntheses[0]).toMatchObject({ roles: [['gate', 'completed']] })
    expect(syntheses[1]).toMatchObject({
      roles: [
        ['partial-b', 'completed'],
        ['slow-c', 'completed'],
      ],
    })
    await expect(card).toHaveAttribute('data-pact-fanout-state', 'settled', { timeout })
    await expect(card.locator('[data-pact-fanout-counter]')).toHaveText('3/3', { timeout })
    await expect(card.locator('[data-pact-fanout-incremental]')).toHaveCount(0, { timeout })
    await expect(j.page.locator('[data-pact-session-warning]')).toHaveCount(0)

    // Verify all 3 result deliveries accepted in SQLite and delivery_mode persisted cleanly.
    const delegations = j.tasks(session)
    expect(delegations.find((d) => d.targetRoleSlug === 'gate')?.deliveryMode).toBe('on_result')
    expect(delegations.find((d) => d.targetRoleSlug === 'partial-b')?.outcomeReason).toBe(
      'Checked half before budget limit',
    )
    const deliveries = j.db.drizzle
      .select()
      .from(resultDeliveries)
      .limit(16)
      .all()
      .filter((d) => d.sessionId === session.id)
    expect(deliveries).toHaveLength(3)
    expect(deliveries.every((d) => d.leadDeliveryState === 'accepted')).toBe(true)
  })
})

async function setLocale(page: Page, locale: 'en' | 'zh-Hans') {
  await page.evaluate(async (nextLocale) => {
    const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
    await bridge.updateLocaleSettings({ preference: nextLocale })
  }, locale)
  await expect.poll(async () => page.evaluate(() => document.documentElement.lang)).toBe(locale)
}

test('concurrent same-checkout sessions write without lock strip, disable Undo with bilingual hover notices, and preserve same-session writer serialization', async () => {
  const screenshotsDir = process.env.PACT_CAPTURE_SCREENSHOTS_DIR
  const capture = async (page: Page, name: string) => {
    if (!screenshotsDir) return
    await mkdir(screenshotsDir, { recursive: true })
    await page.waitForTimeout(220)
    await page.screenshot({ path: join(screenshotsDir, name) })
  }

  await journey(async (j, f) => {
    const root = await checkout(f, 'checkout-lease-ux')
    const { projectId, sessionA, sessionB } = await setup(f, (db) => {
      const pid = randomUUID()
      db.projectCatalogRepository.add({
        id: pid,
        directoryPath: root,
        name: 'Lease UX project',
        kind: 'git',
        createdAt: new Date().toISOString(),
      })
      const a = seed(db, root, 'Fix virtual scroll jump', {
        projectId: pid,
        claude: true,
        fullAccess: true,
      })
      const b = seed(db, root, 'CI status monitor', {
        projectId: pid,
        claude: true,
        fullAccess: true,
        writer: true,
      })
      return { projectId: pid, sessionA: a, sessionB: b }
    })
    void projectId
    await j.launch()

    // 1. Complete a non-overlapping safe turn in Session A so it has an undoable historical card.
    await j.select(sessionA)
    await j.send('[pact-test:modify]')
    await j.reply('Updated colon file.')
    const safeCardA = j.page.locator('[data-pact-workspace-changes]').first()
    await expect(safeCardA).toBeVisible({ timeout })
    await expect(safeCardA.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled({
      timeout,
    })

    // 2. Start a held write turn in Session B on the exact same checkout/branch.
    await j.select(sessionB)
    await j.send('[pact-test:modify-hold:s2]')
    await expect
      .poll(() => j.leases().some((l) => l.sessionId === sessionB.id), { timeout })
      .toBe(true)

    // 3. Switch back to Session A while B is actively writing:
    //    - ZERO cross-session write-lease strip even while typing a draft
    //    - Historical safe card's Undo is temporarily disabled with bilingual hover tooltip
    await j.select(sessionA)
    await expect(j.page.locator('[data-pact-write-lease-strip]')).toHaveCount(0)
    const composerA = j.page.getByRole('combobox', { name: 'Message', exact: true })
    await composerA.fill('Concurrent edit draft')
    await expect(j.page.locator('[data-pact-write-lease-strip]')).toHaveCount(0)
    await composerA.fill('')

    const safeUndoGroup = safeCardA.locator('.group\\/undo')
    await expect(safeCardA.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled({
      timeout,
    })
    await safeUndoGroup.hover()
    await expect(safeUndoGroup.getByRole('tooltip')).toContainText(
      'The workspace is busy. Try Undo again shortly.',
    )
    // Also verify disabled per-file Undo wrapper shows the busy hover tooltip on real desktop!
    const safeFileRow = safeCardA.locator('li').first()
    await expect(safeFileRow).toBeVisible({ timeout })
    await safeFileRow.hover()
    const perFileHintGroup = safeFileRow.locator('.group\\/hint')
    await expect(perFileHintGroup.locator('button')).toBeDisabled({ timeout })
    await perFileHintGroup.hover()
    await expect(perFileHintGroup.getByRole('tooltip')).toContainText(
      'The workspace is busy. Try Undo again shortly.',
    )
    await safeUndoGroup.hover()
    await capture(j.page, '01-busy-historical-undo-en.png')

    await setLocale(j.page, 'zh-Hans')
    await safeFileRow.hover()
    await perFileHintGroup.hover()
    await expect(perFileHintGroup.getByRole('tooltip')).toContainText(
      '工作区正在使用中，请稍后再撤销。',
    )
    await safeUndoGroup.hover()
    await expect(safeUndoGroup.getByRole('tooltip')).toContainText(
      '工作区正在使用中，请稍后再撤销。',
    )
    await capture(j.page, '02-busy-historical-undo-zh.png')
    await setLocale(j.page, 'en')

    // 4. Send a concurrent writable turn in Session A while Session B is STILL writing:
    //    both sessions hold concurrent leases on the same checkout without downgrade!
    await j.send('[pact-test:modify-hold:s1]')
    await expect
      .poll(
        () =>
          j.leases().some((l) => l.sessionId === sessionA.id) &&
          j.leases().some((l) => l.sessionId === sessionB.id),
        { timeout },
      )
      .toBe(true)

    // 5. Release both -> both settle with their own files; committing A's file preserves B's file!
    await release(f, 's1', 's2')
    await j.reply('Held edit settled s1')
    await expect.poll(() => j.leases().length, { timeout }).toBe(0)
    expect(await readFile(join(root, 'session-a.txt'), 'utf8')).toBe('from-s1\n')
    expect(await readFile(join(root, 'edit-s2.txt'), 'utf8')).toBe('from-s2\n')

    await git('git', ['add', 'session-a.txt'], { cwd: root })
    await git(
      'git',
      [
        '-c',
        'user.name=Pact Test',
        '-c',
        'user.email=test@pact.local',
        'commit',
        '-m',
        'Feature A',
      ],
      { cwd: root },
    )
    expect(await readFile(join(root, 'edit-s2.txt'), 'utf8')).toBe('from-s2\n')

    // 6. After both finish:
    //    - Session A's earlier non-overlapping card re-enables Undo!
    //    - Session A's overlapped card stays permanently Undo-disabled with bilingual hover tooltip!
    await expect(safeCardA.getByRole('button', { name: 'Undo', exact: true })).toBeEnabled({
      timeout,
    })
    const overlappedCardA = j.page.locator('[data-pact-workspace-changes]').nth(1)
    await expect(overlappedCardA).toBeVisible({ timeout })
    await expect(overlappedCardA.getByRole('button', { name: 'Undo', exact: true })).toBeDisabled({
      timeout,
    })
    const overlappedUndoGroup = overlappedCardA.locator('.group\\/undo')
    await overlappedUndoGroup.hover()
    await expect(overlappedUndoGroup.getByRole('tooltip')).toContainText(
      'Another session edited files during this turn. Undo is unavailable.',
    )
    await capture(j.page, '03-overlap-undo-disabled-en.png')

    await setLocale(j.page, 'zh-Hans')
    await overlappedUndoGroup.hover()
    await expect(overlappedUndoGroup.getByRole('tooltip')).toContainText(
      '本轮有其他会话同时编辑，无法安全撤销。',
    )
    await capture(j.page, '04-overlap-undo-disabled-zh.png')
    await setLocale(j.page, 'en')

    const changeSetsA = j.db.drizzle
      .select()
      .from(workspaceChangeSets)
      .limit(16)
      .all()
      .filter((row) => row.sessionId === sessionA.id)
    expect(changeSetsA.length).toBeGreaterThanOrEqual(2)
    expect(changeSetsA.some((row) => row.undoUnavailableReason === null)).toBe(true)
    expect(
      changeSetsA.some((row) =>
        row.undoUnavailableReason?.startsWith('Another Session or Run overlapped'),
      ),
    ).toBe(true)

    // 7. In Session B, verify probe-cli runs fully writable when idle, and same-session @writer
    //    still shows current_session strip + preserves Lead Bash while blocking Write.
    await j.select(sessionB)
    await j.send('[pact-test:probe-cli]')
    await expect.poll(async () => (await facts(f, 'cli-probe')).length, { timeout }).toBe(1)
    expect((await facts(f, 'cli-probe')).at(-1)).toMatchObject({
      bashAllowed: true,
      writeBlocked: false,
      hasTempLockNotice: false,
    })

    await j.send('[pact-test:edit:w1]')
    await waitJob(f, 'w1')
    const sameStrip = j.page.locator('[data-pact-write-lease-strip="current_session"]')
    await expect(sameStrip).toBeVisible({ timeout })
    await expect(sameStrip).toContainText('@writer')
    await expect(sameStrip.locator('[data-pact-write-lease-jump]')).toHaveCount(0)
    await j.send('[pact-test:probe-cli]')
    await expect.poll(async () => (await facts(f, 'cli-probe')).length, { timeout }).toBe(2)
    expect((await facts(f, 'cli-probe')).at(-1)).toMatchObject({
      bashAllowed: true,
      writeBlocked: true,
      hasTempLockNotice: true,
    })

    // 8. Release @writer -> wait for synthesis completion & strip auto-clear -> next probe-cli runs writable!
    await release(f, 'w1')
    await j.reply('Joined reports: writer completed')
    await expect(j.page.locator('[data-pact-write-lease-strip]')).toHaveCount(0, { timeout })
    await j.send('[pact-test:probe-cli]')
    await expect.poll(async () => (await facts(f, 'cli-probe')).length, { timeout }).toBe(3)
    expect((await facts(f, 'cli-probe')).at(-1)).toMatchObject({
      bashAllowed: true,
      writeBlocked: false,
      hasTempLockNotice: false,
    })
  })
})

test('E2E-12 | mid-@advisor main chat restores writable synthesis, logs runAccess=writable, and keeps Bash/Write available', async () => {
  await journey(async (j, f) => {
    const root = await checkout(f, 'synthesis-write-restore')
    const session = await setup(f, (db) =>
      seed(db, root, 'Synthesis Write Restore', {
        claude: true,
        fullAccess: true,
      }),
    )
    await j.launch()
    await j.app!.evaluate(({ Menu }) => {
      const entry = Menu.getApplicationMenu()
        ?.items.find((i) => i.label === 'Diagnostics')
        ?.submenu?.items.find((i) => i.label === 'Debug logging (30 minutes)')
      if (!entry) throw Error('Diagnostic controls unavailable')
      if (!entry.checked)
        entry.click(entry, undefined, {
          shiftKey: false,
          ctrlKey: false,
          altKey: false,
          metaKey: false,
          triggeredByAccelerator: false,
        })
    })
    await j.select(session)
    await expect(j.page.getByRole('button', { name: /Full access/u })).toBeVisible({ timeout })

    // 1. Delegate read-only @advisor and hold it open.
    await j.send('[pact-test:fan:advisor]')
    await waitJob(f, 'advisor')

    // 2. Chat with Lead in main Composer while @advisor is running (0 file edits, bumps intentRevision).
    await j.send('[pact-test:answer:midchat]')
    await j.reply('Foreground reply midchat')

    // 3. Release @advisor -> delegation_synthesis runs with restored write access and zero warnings/breaker alerts.
    await release(f, 'advisor')
    await j.reply('Joined reports: advisor completed')
    await expect(j.page.locator('[data-pact-loop-breaker]')).toHaveCount(0)
    await expect(j.page.locator('[data-pact-session-warning]')).toHaveCount(0)

    const synthRun = j.db.drizzle
      .select()
      .from(agentRuns)
      .all()
      .find((row) => row.sessionId === session.id && row.runPurpose === 'delegation_synthesis')
    expect(synthRun).toBeDefined()
    expect(synthRun?.turnWriteAccess).toBe('write')
    expect(synthRun?.roleCapability).toBe('write')

    // 4. Verify structured zero-PII runAccess diagnostic record persisted to JSONL log.
    const logPath = join(dirname(f.databaseFile), 'logs/development/pact-0.jsonl')
    await expect
      .poll(
        async () => {
          const text = await readFile(logPath, 'utf8').catch(() => '')
          const lines = text
            .slice(0, text.lastIndexOf('\n') + 1)
            .split('\n')
            .filter(Boolean)
          for (const line of lines) {
            const parsed = diagnosticRecordSchema.safeParse(JSON.parse(line))
            if (
              parsed.success &&
              parsed.data.operation === 'send' &&
              parsed.data.scope === 'run' &&
              parsed.data.phase === 'dispatched' &&
              parsed.data.runId === synthRun!.id &&
              parsed.data.runAccess
            ) {
              return parsed.data.runAccess
            }
          }
          return undefined
        },
        { timeout },
      )
      .toEqual({
        purpose: 'delegation_synthesis',
        writeAccess: 'write',
        readOnlyTier: 'none',
        reason: 'writable',
        intentChanged: true,
      })

    // 5. Confirm Bash and Write remain fully available immediately after synthesis.
    await j.send('[pact-test:probe-cli]')
    await expect.poll(async () => (await facts(f, 'cli-probe')).length, { timeout }).toBe(1)
    expect((await facts(f, 'cli-probe')).at(-1)).toMatchObject({
      bashAllowed: true,
      writeBlocked: false,
      hasTempLockNotice: false,
    })
  })
})
