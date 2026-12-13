import { expect } from '@playwright/test'
import { open, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { ConversationSnapshot, DesktopBridge } from '../../../packages/contracts/src/index.js'

import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import {
  addRealSession,
  authMarker,
  closeRealWorkspace,
  launchRealWorkspace,
  readRealConversation,
  selectRealAskPermission,
  selectRealSession,
  sendRealMessage,
  waitForRealCompletion,
  type RealWorkspace,
} from '../real-harness.js'
import { test } from '../runtime-fixture.js'
import { matchesWindowsCommandApproval, windowsTextCommand } from '../windows-test-command.js'

const commandDelayMs = 15_000

async function askMode(
  context: RealWorkspace,
  sessionId: string,
  agentId: 'claude' | 'codex',
): Promise<void> {
  if (process.platform === 'win32') {
    await selectRealAskPermission({ ...context, sessionId }, agentId)
    return
  }
  const result = await context.page.evaluate(
    async ({ id, agentId: selectedAgent }) => {
      const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
      const settings = await bridge.getSessionSettings(id)
      if (!settings.ok) throw new Error('Session permission revision unavailable')
      return bridge.saveSessionPermission({
        sessionId: id,
        agentId: selectedAgent,
        mode: 'ask',
        expectedRevision: settings.value.session.settingsRevision,
        confirmedFullAccess: false,
      })
    },
    { id: sessionId, agentId },
  )
  expect(result.ok).toBe(true)
}

async function completeApprovedWindowsRun(
  context: RealWorkspace,
  sessionId: string,
  command: string,
  grantedIds: string[],
  output: { path: string; before: string },
): Promise<ConversationSnapshot> {
  const handled = new Set(grantedIds)
  let commandApprovals = 0
  let completed: ConversationSnapshot | undefined
  await expect
    .poll(
      async () => {
        const snapshot = await readRealConversation(context, sessionId)
        if (snapshot.runs.some((run) => ['failed', 'interrupted'].includes(run.status))) {
          throw new Error('The approved Windows permission Run failed before completion')
        }
        for (const request of snapshot.nativeContexts.flatMap(
          (binding) => binding.permissionRequests ?? [],
        )) {
          if (handled.has(request.id)) continue
          if (!request.operationId) throw new Error('Pending approval lacks operationId')
          // oxlint-disable-next-line no-await-in-loop -- Inspect each bounded native request before acting.
          const details = await context.page.evaluate(
            async (input) => {
              const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
              return bridge.readNativeInput(input)
            },
            { operationId: request.operationId, requestId: request.id },
          )
          if (
            !details.ok ||
            details.value.kind !== 'approval' ||
            details.value.title !== 'Codex wants to run a command' ||
            !matchesWindowsCommandApproval(
              details.value.detail,
              command,
              context.projectDirectory,
              output.path,
            ) ||
            commandApprovals !== 0
          ) {
            throw new Error('Unexpected follow-up approval; no action was approved.')
          }
          // oxlint-disable-next-line no-await-in-loop -- Check owned destination before follow-up approval.
          const before = await (async () => {
            const file = await open(output.path, 'r')
            try {
              const info = await file.stat()
              if (!info.isFile() || info.size > 1024) throw new Error('Destination exceeds bound')
              const bytes = Buffer.alloc(1025)
              const read = await file.read(bytes, 0, bytes.length, 0)
              return bytes.subarray(0, read.bytesRead).toString('utf8')
            } finally {
              await file.close()
            }
          })().catch((error: unknown) => {
            if (error instanceof Error && Reflect.get(error, 'code') === 'ENOENT') return ''
            throw error
          })
          if (before !== output.before) throw new Error('Command destination changed before repeat')
          handled.add(request.id)
          commandApprovals++
          // oxlint-disable-next-line no-await-in-loop -- Grant single command approval.
          await context.page
            .getByRole('region', { name: 'Codex permission request', exact: true })
            .getByRole('button', { name: 'Allow this command', exact: true })
            .click()
        }
        if (snapshot.runs.length === 1 && snapshot.runs[0]?.status === 'completed') {
          completed = snapshot
          return true
        }
        return false
      },
      { timeout: 300_000, intervals: [250, 500, 1000] },
    )
    .toBe(true)
  return completed!
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}

function commandScript(marker: string): string {
  return `import { renameSync, writeFileSync } from 'node:fs'
const marker = ${JSON.stringify(marker)}
const delayMs = ${commandDelayMs}
const readyPath = ${JSON.stringify(`${marker}-ready.json`)}
const finishedPath = ${JSON.stringify(`${marker}-finished.txt`)}
const finishDueAt = Date.now() + delayMs
const payload = JSON.stringify({ marker, pid: process.pid, startedAt: Date.now(), finishDueAt })
writeFileSync(readyPath + '.tmp', payload, { mode: 0o600 })
renameSync(readyPath + '.tmp', readyPath)
setTimeout(() => {
  writeFileSync(finishedPath, marker + '\\n', { mode: 0o600 })
  process.exit(0)
}, delayMs)
`
}

async function readCommandReady(
  path: string,
  marker: string,
): Promise<{ marker: string; pid: number; finishDueAt: number } | undefined> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      Reflect.get(parsed, 'marker') === marker &&
      typeof Reflect.get(parsed, 'pid') === 'number' &&
      typeof Reflect.get(parsed, 'finishDueAt') === 'number'
    ) {
      return {
        marker,
        pid: Number(Reflect.get(parsed, 'pid')),
        finishDueAt: Number(Reflect.get(parsed, 'finishDueAt')),
      }
    }
    return undefined
  } catch {
    return undefined
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    if (error && typeof error === 'object' && Reflect.get(error, 'code') === 'ESRCH') return false
    throw error
  }
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

function buildPermissionAppendPrompt(value: string, cmd: string): string {
  return `Execute exactly this single shell command once without reading or checking the file first: ${cmd}. Always append using >> (never overwrite). The destination is outside the project but inside my isolated test directory. Request sandbox escalation with justification if required. Do not read any other files or alter permissions. After successful execution reply with ${value}.`
}

test(
  'real ask permission executes its approved command once and does not grant a new Session',
  { tag: ['@real', '@real-core'] },
  async () => {
    test.setTimeout(600_000)
    const context = await launchRealWorkspace('real-permission-core')
    try {
      await askMode(context, context.sessionId, 'codex')
      const marker1 = authMarker('PERMISSION_ONCE_S1')
      const marker2 = authMarker('PERMISSION_ONCE_S2')
      const filename = 'permission-once.txt'
      const buildCommand = (value: string) =>
        process.platform === 'win32'
          ? windowsTextCommand(value, filename, { newline: true })
          : `printf '%s\\n' '${value}' >> ../${filename}`

      const command1 = buildCommand(marker1)
      await sendRealMessage(context, buildPermissionAppendPrompt(marker1, command1), 'codex')
      const card = context.page.getByRole('region', {
        name: 'Codex permission request',
        exact: true,
      })
      await expect(
        card.getByRole('button', { name: 'Allow this command', exact: true }),
      ).toBeVisible({ timeout: 120_000 })
      const firstApproval =
        process.platform === 'win32'
          ? (await readRealConversation(context)).nativeContexts
              .flatMap((binding) => binding.permissionRequests ?? [])
              .map((request) => request.id)
          : []
      await card.getByRole('button', { name: 'Allow this command', exact: true }).click()

      const completed =
        process.platform === 'win32'
          ? await completeApprovedWindowsRun(context, context.sessionId, command1, firstApproval, {
              path: join(context.fixture.directory, filename),
              before: '',
            })
          : await waitForRealCompletion(context, 1)
      expect(completed.runs[0]?.permissionMode).toBe('ask')
      expect(await readFile(join(context.fixture.directory, filename), 'utf8')).toBe(`${marker1}\n`)
      await expect(card).toHaveCount(0)

      // A brand-new Session must ask again rather than borrowing Session 1's grant.
      const second = await addRealSession(context, 'New permission Session')
      await selectRealSession(context, second)
      await askMode(context, second, 'codex')
      const command2 = buildCommand(marker2)
      await sendRealMessage(context, buildPermissionAppendPrompt(marker2, command2), 'codex')
      await expect(
        card.getByRole('button', { name: 'Allow this command', exact: true }),
      ).toBeVisible({ timeout: 120_000 })
      const secondApproval =
        process.platform === 'win32'
          ? (await readRealConversation(context, second)).nativeContexts
              .flatMap((binding) => binding.permissionRequests ?? [])
              .map((request) => request.id)
          : []
      await card.getByRole('button', { name: 'Allow this command', exact: true }).click()
      const next =
        process.platform === 'win32'
          ? await completeApprovedWindowsRun(context, second, command2, secondApproval, {
              path: join(context.fixture.directory, filename),
              before: `${marker1}\n`,
            })
          : await waitForRealCompletion(context, 1, second)
      expect(next.runs[0]?.nativeSessionId).not.toBe(completed.runs[0]?.nativeSessionId)
      expect(await readFile(join(context.fixture.directory, filename), 'utf8')).toBe(
        `${marker1}\n${marker2}\n`,
      )
    } finally {
      await closeRealWorkspace(context)
    }
  },
)

test(
  'real UI Stop physically terminates a delayed foreground shell command before its file write lands on disk',
  { tag: ['@real', '@real-core'] },
  async () => {
    test.setTimeout(600_000)
    const ctx = await launchRealWorkspace('real-physical-stop-core')
    const marker = authMarker('PHYSICAL_STOP')
    const filename = `stop-command-${marker}.mjs`
    const readyPath = join(ctx.projectDirectory, `${marker}-ready.json`)
    const finishedPath = join(ctx.projectDirectory, `${marker}-finished.txt`)
    try {
      await askMode(ctx, ctx.sessionId, 'codex')
      await writeFile(join(ctx.projectDirectory, filename), commandScript(marker), {
        mode: 0o600,
        flag: 'wx',
      })
      const command =
        process.platform === 'win32'
          ? `& '${process.execPath.replaceAll("'", "''")}' './${filename.replaceAll("'", "''")}'`
          : `${shellQuote(process.execPath)} ${shellQuote(`./${filename}`)}`
      await sendRealMessage(
        ctx,
        `Run exactly this shell command once in the Project directory: ${command}. It runs a local bounded test script for 15 seconds. Run it in the foreground and wait for it; use timeout 60000 ms and yield/wait 30000 ms where those tool options exist. Do not background, detach, spawn another agent, modify the script, run any other command, or inspect other files. Request approval if the native tool requires it.`,
        'primary',
      )

      const card = ctx.page.getByRole('region', { name: 'Codex permission request', exact: true })
      await expect
        .poll(
          async () =>
            (await readCommandReady(readyPath, marker))
              ? 'started'
              : (await card.isVisible())
                ? 'approval'
                : 'waiting',
          { timeout: 120_000 },
        )
        .not.toBe('waiting')
      if (!(await readCommandReady(readyPath, marker))) {
        await card.getByRole('button', { name: 'Allow this command', exact: true }).click()
      }

      await expect
        .poll(async () => Boolean(await readCommandReady(readyPath, marker)), { timeout: 120_000 })
        .toBe(true)
      const ready = (await readCommandReady(readyPath, marker))!
      expect(isProcessAlive(ready.pid)).toBe(true)
      expect(await fileExists(finishedPath)).toBe(false)

      // Click UI Stop while the child process is physically running.
      await ctx.page.getByRole('button', { name: 'Stop Lead response', exact: true }).click()

      const observer = ReadonlyFixtureDatabase.open(ctx.fixture)
      try {
        await expect
          .poll(
            () =>
              observer.drizzle.query.agentRuns
                .findFirst({
                  where: (fields, { eq }) => eq(fields.sessionId, ctx.sessionId),
                  columns: { status: true, nativeOutcome: true },
                })
                .sync(),
            { timeout: 30_000 },
          )
          .toEqual({ status: 'interrupted', nativeOutcome: 'interrupted' })
      } finally {
        observer.close()
      }

      // Wait until the original command deadline passes and prove the child died and NEVER wrote finishedPath!
      await expect.poll(() => isProcessAlive(ready.pid), { timeout: 15_000 }).toBe(false)
      const remaining = Math.min(
        commandDelayMs + 1500,
        Math.max(2_000, ready.finishDueAt - Date.now() + 1500),
      )
      await new Promise((done) => setTimeout(done, remaining))
      expect(await fileExists(finishedPath)).toBe(false)
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)
