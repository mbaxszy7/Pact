import { expect } from '@playwright/test'
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'

import type { DesktopBridge } from '../../../packages/contracts/src/index.js'

import { ReadonlyFixtureDatabase } from '../readonly-fixture-database.js'
import {
  authMarker,
  closeRealWorkspace,
  ensureRealWritableRole,
  launchRealWorkspace,
  readRealConversation,
  selectRealConfiguredEffort,
  sendRealMessage,
  type RealWorkspace,
} from '../real-harness.js'
import { test } from '../runtime-fixture.js'

const execFileAsync = promisify(execFile)

async function commitWorkspaceFiles(directory: string, files: readonly string[]): Promise<void> {
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Pact Real E2E',
    GIT_AUTHOR_EMAIL: 'real-e2e@pact.invalid',
    GIT_COMMITTER_NAME: 'Pact Real E2E',
    GIT_COMMITTER_EMAIL: 'real-e2e@pact.invalid',
  }
  await execFileAsync('git', ['add', ...files], { cwd: directory, env: gitEnv })
  await execFileAsync('git', ['commit', '-q', '-m', 'Seed delegation fixtures'], {
    cwd: directory,
    env: gitEnv,
  })
}

async function approveOwnedSpecialistPermission(
  ctx: RealWorkspace,
  specialistAgent: 'claude' | 'codex',
  expectedPath: string,
  state: { approved: number },
): Promise<void> {
  const regionName =
    specialistAgent === 'claude' ? 'Claude Code permission request' : 'Codex permission request'
  const card = ctx.page.getByRole('region', { name: regionName, exact: true })
  if (!(await card.isVisible())) return
  const buttonCandidates =
    specialistAgent === 'claude'
      ? ['Allow this tool call']
      : ['Allow these file changes', 'Allow this command']
  for (const buttonName of buttonCandidates) {
    const once = card.getByRole('button', { name: buttonName, exact: true })
    // oxlint-disable-next-line no-await-in-loop -- Check each bounded real permission action in priority order.
    if (!(await once.isVisible())) continue
    // oxlint-disable-next-line no-await-in-loop -- Inspect visible card scope before clicking.
    const text = await card.innerText()
    if (
      !text.includes(expectedPath) &&
      !text.includes(ctx.projectDirectory) &&
      !text.includes('Write') &&
      !text.includes('Edit')
    ) {
      throw new Error(`Unexpected real specialist permission scope for ${specialistAgent}`)
    }
    if (++state.approved > 4) {
      throw new Error(`Excessive specialist permission prompts for ${specialistAgent}`)
    }
    // oxlint-disable-next-line no-await-in-loop -- Grant one owned action at a time.
    await once.click()
    return
  }
}

async function readSafeDelegationDiagnostics(ctx: RealWorkspace) {
  const snapshot = await readRealConversation(ctx).catch(() => undefined)
  const delegations = readDelegationRows(ctx).map((row) => ({
    slug: row.targetRoleSlug,
    capability: row.capability,
    turnWriteAccess: row.turnWriteAccess,
    status: row.status,
    approvalPromptJson: row.approvalPromptJson,
    declineReason: row.declineReason,
    hasParent: Boolean(row.parentRunId),
    hasSpecialist: Boolean(row.specialistRunId),
    hasResume: Boolean(row.resumeLeadRunId),
    resumeClaimed: Boolean(row.resumeClaimedAt),
  }))
  const runs = (snapshot?.runs ?? []).map((run) => ({
    id: run.id.slice(0, 8),
    agentId: run.agentId,
    roleId: run.roleId,
    roleSlug: run.roleSlug,
    turnWriteAccess: run.turnWriteAccess,
    permissionMode: run.permissionMode,
    status: run.status,
    outcome: run.nativeOutcome,
    effects: run.nativeEffectsState,
    failureKind: run.failureKind,
    fileCount: run.workspaceChanges?.fileCount ?? 0,
  }))
  const pendingInteractions = (snapshot?.pendingNativeInteractions ?? []).map((item) => ({
    agentId: item.agentId,
    kind: item.request.kind ?? 'approval',
    operationId: item.request.operationId?.slice(0, 8),
  }))
  const permissionCardVisible = await ctx.page
    .locator('[data-pact-native-permission]')
    .count()
    .catch(() => -1)
  const delegationBars = await ctx.page
    .locator('[data-pact-delegation-bar]')
    .evaluateAll((nodes) => nodes.map((n) => n.getAttribute('data-pact-delegation-bar')))
    .catch(() => [])
  const lastAssistant = snapshot?.messages
    .findLast((msg) => msg.role === 'assistant')
    ?.content.slice(0, 400)
  return {
    delegations,
    runs,
    pendingInteractions,
    permissionCardVisible,
    delegationBars,
    lastAssistant,
  }
}

function readDelegationRows(ctx: RealWorkspace) {
  const db = ReadonlyFixtureDatabase.open(ctx.fixture)
  try {
    return db.drizzle.query.roleDelegations
      .findMany({
        where: (fields, { eq }) => eq(fields.sessionId, ctx.sessionId),
      })
      .sync()
  } finally {
    db.close()
  }
}

async function waitForCompletedDelegation(
  ctx: RealWorkspace,
  options: {
    readonly targetRoleSlug: string
    readonly capability: 'read_only' | 'write'
    readonly specialistAgent: 'claude' | 'codex'
    readonly expectedPath?: string
    readonly deadlineAt: number
  },
): Promise<{
  readonly parentRunId: string
  readonly specialistRunId: string
  readonly resumeLeadRunId: string
}> {
  const permissionState = { approved: 0 }
  let settled:
    | {
        readonly parentRunId: string
        readonly specialistRunId: string
        readonly resumeLeadRunId: string
      }
    | undefined

  await expect
    .poll(
      async () => {
        if (options.expectedPath) {
          await approveOwnedSpecialistPermission(
            ctx,
            options.specialistAgent,
            options.expectedPath,
            permissionState,
          )
        }
        const snapshot = await readRealConversation(ctx)
        const failedRun = snapshot.runs.find((run) => run.status === 'failed')
        if (failedRun) {
          throw new Error(
            `Real delegation run failed (${failedRun.agentId}/${failedRun.roleId ?? 'lead'}: ${failedRun.failureKind ?? 'unknown'})`,
          )
        }
        const rows = readDelegationRows(ctx).filter(
          (row) =>
            row.targetRoleSlug === options.targetRoleSlug && row.capability === options.capability,
        )
        const row = rows.at(-1)
        if (!row) return false
        if (row.status === 'failed' || row.status === 'cancelled' || row.status === 'declined') {
          throw new Error(
            `Delegation to @${options.targetRoleSlug} ended unexpectedly with status=${row.status} (${row.declineReason ?? 'no reason'})`,
          )
        }
        if (
          row.status !== 'completed' ||
          !row.specialistRunId ||
          !row.resumeLeadRunId ||
          !row.parentRunId
        ) {
          return false
        }
        const resumeRun = snapshot.runs.find((run) => run.id === row.resumeLeadRunId)
        if (
          !resumeRun ||
          resumeRun.status !== 'completed' ||
          resumeRun.nativeOutcome !== 'completed' ||
          resumeRun.nativeEffectsState !== 'settled'
        ) {
          return false
        }
        settled = {
          parentRunId: row.parentRunId,
          specialistRunId: row.specialistRunId,
          resumeLeadRunId: row.resumeLeadRunId,
        }
        return true
      },
      {
        timeout: Math.min(120_000, Math.max(1, options.deadlineAt - Date.now())),
        intervals: [500, 1000, 1500],
      },
    )
    .toBe(true)

  return settled!
}

for (const leadAgent of ['claude', 'codex'] as const) {
  const specialistAgent: 'claude' | 'codex' = leadAgent === 'claude' ? 'codex' : 'claude'
  const leadLabel = leadAgent === 'claude' ? 'Claude' : 'Codex'

  test(
    `real ${leadLabel} Lead delegates read-only @advisor and writable @worker via delegate_role with Proposal Bar approval`,
    { tag: ['@real', '@real-extended'] },
    async () => {
      test.setTimeout(480_000)
      const deadlineAt = Date.now() + 450_000
      const ctx = await launchRealWorkspace(`real-delegate-${leadAgent}-lead`)
      try {
        await selectRealConfiguredEffort(ctx, ['codex', 'claude'], leadAgent)
        await ensureRealWritableRole(ctx, specialistAgent, 'worker', 'Worker')

        const factToken = authMarker(`DELEGATE_FACT_${leadAgent.toUpperCase()}`)
        const writeToken = authMarker(`DELEGATE_WRITE_${leadAgent.toUpperCase()}`)
        const factSource = `export const FACT_TOKEN = '${factToken}'\n`
        const initialTarget = "export const DELEGATED_VALUE = 'pending'\n"
        await writeFile(join(ctx.projectDirectory, 'delegation-fact.mjs'), factSource, 'utf8')
        await writeFile(join(ctx.projectDirectory, 'delegated-target.mjs'), initialTarget, 'utf8')
        await commitWorkspaceFiles(ctx.projectDirectory, [
          'delegation-fact.mjs',
          'delegated-target.mjs',
        ])

        // Step A: Read-only delegation via delegate_role -> auto-dispatches @advisor (ephemeral_cold) -> resumes Lead.
        await sendRealMessage(
          ctx,
          [
            'You MUST NOT read delegation-fact.mjs, inspect project files, edit files, or run shell commands yourself.',
            'Instead, immediately call the Pact MCP tool delegate_role exactly once with:',
            '- roleSlug: "advisor"',
            '- goal: "Read delegation-fact.mjs and report the exact FACT_TOKEN value without editing any files"',
            '- doneCriteria: "Exact FACT_TOKEN string from delegation-fact.mjs"',
            'After calling delegate_role, write one brief sentence and end this turn immediately so Pact can run @advisor and resume you with the result.',
          ].join('\n'),
          'primary',
        )

        const advisorDelegation = await waitForCompletedDelegation(ctx, {
          targetRoleSlug: 'advisor',
          capability: 'read_only',
          specialistAgent,
          deadlineAt,
        })

        // Read-only specialist must not modify workspace files, and resumed Lead must receive & cite FACT_TOKEN.
        expect(await readFile(join(ctx.projectDirectory, 'delegation-fact.mjs'), 'utf8')).toBe(
          factSource,
        )
        expect(await readFile(join(ctx.projectDirectory, 'delegated-target.mjs'), 'utf8')).toBe(
          initialTarget,
        )
        const afterAdvisorSnapshot = await readRealConversation(ctx)
        const advisorRun = afterAdvisorSnapshot.runs.find(
          (run) => run.id === advisorDelegation.specialistRunId,
        )!
        const advisorResumeMessage = afterAdvisorSnapshot.messages.find(
          (msg) => msg.role === 'assistant' && msg.runId === advisorDelegation.resumeLeadRunId,
        )
        expect(advisorRun.agentId).toBe(specialistAgent)
        expect(advisorRun.roleId).toBe('builtin:advisor')
        expect(advisorRun.nativeSessionId).toBeTruthy()
        expect(advisorResumeMessage?.content).toContain(factToken)
        // M1 + M5c + M6 real CLI regression checks: zero spurious background warnings on cold drain,
        // deliveryMode persisted as 'with_batch', and Done single DelegatedExpertRow stays quiet 1-line with SpecialistDetailPanel outcome badge.
        await expect(ctx.page.locator('[data-pact-session-warning]')).toHaveCount(0)
        const advisorRowDb = readDelegationRows(ctx).find(
          (row) => row.specialistRunId === advisorDelegation.specialistRunId,
        )
        expect(advisorRowDb?.deliveryMode).toBe('with_batch')
        const advisorExpertRow = ctx.page.locator(
          `[data-pact-specialist-row="${advisorDelegation.specialistRunId}"]`,
        )
        await expect(advisorExpertRow).toBeVisible({ timeout: 15_000 })
        await expect(advisorExpertRow.locator('[data-pact-expert-row-reason]')).toHaveCount(0)
        await advisorExpertRow.locator('button').first().click()
        await expect(ctx.page.locator('[data-pact-specialist-outcome]')).toBeVisible({
          timeout: 15_000,
        })
        await ctx.page.getByRole('button', { name: 'Close specialist details' }).click()

        // Step B: Writable delegation via delegate_role -> real Git Proposal Bar (`write_git`) -> Allow once -> @worker edits file -> resumes Lead.
        await sendRealMessage(
          ctx,
          [
            'You MUST NOT edit files, create files, or run shell commands yourself.',
            'Instead, immediately call the Pact MCP tool delegate_role exactly once with:',
            '- roleSlug: "worker"',
            `- goal: "Edit delegated-target.mjs to replace 'pending' with '${writeToken}' without touching any other file"`,
            `- doneCriteria: "delegated-target.mjs exports DELEGATED_VALUE = '${writeToken}'"`,
            'After calling delegate_role, write one brief sentence and end this turn immediately.',
          ].join('\n'),
          'primary',
        )

        const proposalBar = ctx.page.locator('[data-pact-delegation-bar="write_git"]')
        await expect(proposalBar).toBeVisible({ timeout: Math.max(1, deadlineAt - Date.now()) })
        await expect(proposalBar).toContainText('Lead wants @worker to edit files')
        await proposalBar.getByRole('button', { name: 'Allow once', exact: true }).click()

        const workerDelegation = await waitForCompletedDelegation(ctx, {
          targetRoleSlug: 'worker',
          capability: 'write',
          specialistAgent,
          expectedPath: 'delegated-target.mjs',
          deadlineAt,
        })

        await expect(proposalBar).toHaveCount(0, { timeout: 30_000 })
        const updatedTarget = await readFile(
          join(ctx.projectDirectory, 'delegated-target.mjs'),
          'utf8',
        )
        expect(updatedTarget).toContain(writeToken)

        const finalSnapshot = await readRealConversation(ctx)
        const workerRun = finalSnapshot.runs.find(
          (run) => run.id === workerDelegation.specialistRunId,
        )!
        expect(workerRun.agentId).toBe(specialistAgent)
        expect(workerRun.roleId).not.toBe('lead')
        expect(workerRun.roleId).not.toBe('builtin:advisor')
        expect(workerRun.nativeSessionId).toBeTruthy()
        // Read-only @advisor (ephemeral_cold) and persistent @worker MUST NOT share a native session.
        expect(workerRun.nativeSessionId).not.toBe(advisorRun.nativeSessionId)

        // Verify workspace changes were recorded on the specialist run.
        let changePage:
          | {
              readonly state: string
              readonly filePaths: string[]
            }
          | undefined
        await expect
          .poll(
            async () => {
              const res = await ctx.page.evaluate(async (changeSetId) => {
                const bridge: DesktopBridge = Reflect.get(globalThis, 'pact')
                return bridge.readWorkspaceChanges({ changeSetId })
              }, workerRun.id)
              if (!res.ok) return false
              changePage = {
                state: res.value.changeSet.state,
                filePaths: res.value.files.map((file) => file.path),
              }
              return res.value.changeSet.state === 'ready'
            },
            { timeout: 60_000, intervals: [250, 500] },
          )
          .toBe(true)
        expect(changePage?.filePaths).toContain('delegated-target.mjs')

        // Verify all 6 runs (2 x [parent, specialist, resume]) completed cleanly on their expected agents.
        const allDelegations = readDelegationRows(ctx)
        expect(allDelegations.filter((row) => row.status === 'completed')).toHaveLength(2)
        for (const delegation of [advisorDelegation, workerDelegation]) {
          expect(
            new Set([
              delegation.parentRunId,
              delegation.specialistRunId,
              delegation.resumeLeadRunId,
            ]).size,
          ).toBe(3)
          const parentRun = finalSnapshot.runs.find((run) => run.id === delegation.parentRunId)
          const resumeRun = finalSnapshot.runs.find((run) => run.id === delegation.resumeLeadRunId)
          expect(parentRun?.agentId).toBe(leadAgent)
          expect(resumeRun?.agentId).toBe(leadAgent)
        }
        await expect(ctx.page.getByRole('combobox', { name: 'Message' })).toBeEnabled({
          timeout: 30_000,
        })
      } catch (error) {
        const diag = await readSafeDelegationDiagnostics(ctx).catch(() => ({ diagFailed: true }))
        console.log(`[pact-real-delegation:${leadAgent}] ${JSON.stringify(diag)}`)
        throw error
      } finally {
        await closeRealWorkspace(ctx)
      }
    },
  )
}
