import { createHash } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { opendir, lstat, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'

import type { AgentPromptEnvelope } from '@pact/agent-runtime'
import type { AgentRun, WorkspaceFreshness } from '@pact/contracts'

import { RunOperationConflictError } from '@pact/persistence'

import type { ConversationRuntimeCore } from '../conversation-runtime-core'

import {
  sameCheckoutOrPathOverlap,
  tryCheckoutId,
} from '../../workspace-changes/workspace-checkpoint-ops'
import {
  captureReadOnlyGitSnapshot,
  setBoundedMapEntry,
  type ReadOnlyGitSnapshotResult,
  type ReadOnlyGitAuditEntry,
} from './read-only-dirty-check'
import { workspaceIdentity } from './workspace-write-lease-coordinator'

type Stamp = { tree: string; entries: [string, string, string][]; complete: boolean }
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value))
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function stamp(snapshot?: ReadOnlyGitSnapshotResult): Stamp | undefined {
  if (snapshot?.status !== 'captured') return undefined
  const s = snapshot.snapshot
  const entries: Stamp['entries'] = []
  let complete = true
  const submodules = [...(s.submodules ?? [])]
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([key, sub]) => {
      const child = sub.nestedSnapshot
        ? stamp({ status: 'captured', snapshot: sub.nestedSnapshot })
        : undefined
      if (sub.unavailableReason || (sub.initialized && !child) || (child && !child.complete))
        complete = false
      return [key, sub.gitlinkOid, sub.initialized, child ? digest(child) : null]
    })
  let size = 0
  for (const [key, item] of [...s.entries].toSorted(([a], [b]) => a.localeCompare(b))) {
    if (item.digestCoverage === 'metadata_only') complete = false
    const entry: [string, string, string] = [
      item.displayPath,
      digest([key, item]),
      item.entryType === 'file' ? item.contentDigest : '',
    ]
    size += bytes(entry) + 1
    if (size > 64 * 1024) {
      complete = false
      break
    }
    entries.push(entry)
  }
  return {
    tree: digest([s.rootDevice, s.rootInode, s.subtreeTreeOid, s.headCommitOid, ...submodules]),
    entries,
    complete,
  }
}
// Directory projects have no Git index. Compare bounded file identities without
// opening contents or traversing symlinks. An incomplete walk cannot authorize approval.
async function directoryStamp(
  cwd: string,
  dbFile: string | undefined,
  signal?: AbortSignal,
): Promise<Stamp | undefined> {
  const deadline = Date.now() + 4000
  try {
    const root = await realpath(cwd)
    const entries: Stamp['entries'] = []
    let size = 0
    async function visit(rel: string): Promise<boolean> {
      if (signal?.aborted || Date.now() > deadline || rel.length > 4096) return false
      const dir = join(root, rel)
      if ((await realpath(dir)) !== dir) return false
      for await (const file of await opendir(dir)) {
        if (
          dbFile &&
          ['', '-wal', '-shm', '-journal'].some((ext) => join(dir, file.name) === dbFile + ext)
        )
          continue
        if (signal?.aborted || entries.length >= 512 || Date.now() > deadline) return false
        const path = rel ? rel + '/' + file.name : file.name
        const info = await lstat(join(root, path), { bigint: true })
        if (!info.isFile() && !info.isDirectory()) return false
        const entry: Stamp['entries'][number] = [
          path,
          digest(
            [info.dev, info.ino, info.mode, info.size, info.ctimeNs, info.mtimeNs].map(String),
          ),
          '',
        ]
        size += bytes(entry) + 1
        if (size > 65536) return false
        entries.push(entry)
        if (info.isDirectory() && !(await visit(path))) return false
      }
      return true
    }
    const info = await lstat(root, { bigint: true })
    const complete = await visit('')
    return {
      tree: 'dir:' + digest([String(info.dev), String(info.ino)]),
      entries: entries.toSorted(([a], [b]) => a.localeCompare(b)),
      complete,
    }
  } catch {
    return undefined
  }
}
async function currentStamp(
  cwd: string,
  prior: Stamp | undefined,
  dbFile: string | undefined,
  signal?: AbortSignal,
) {
  return prior?.tree.startsWith('dir:')
    ? directoryStamp(cwd, dbFile, signal)
    : stamp(await captureReadOnlyGitSnapshot(cwd, signal).catch(() => undefined))
}
function decode(raw?: string | null): Stamp | undefined {
  return raw ? JSON.parse(raw) : undefined
}
function changed(a: Stamp | undefined, b: Stamp | undefined, paths: Set<string>) {
  if (!a || !b) return true
  const old = new Map(a.entries.map(([path, hash]) => [path, hash]))
  let different = a.tree !== b.tree
  for (const [path, hash] of b.entries) {
    if (old.get(path) !== hash) {
      paths.add(path)
      different = true
    }
    old.delete(path)
  }
  for (const path of old.keys()) paths.add(path)
  return different || old.size > 0
}
function boundedDiff(path: string, before: string, after: string) {
  const a = before.split('\n'),
    b = after.split('\n')
  let i = 0
  while (i < a.length && i < b.length && a[i] === b[i]) i++
  let j = a.length,
    k = b.length
  while (j > i && k > i && a[j - 1] === b[k - 1]) {
    j--
    k--
  }
  return (
    [
      JSON.stringify(path),
      '@@ line ' + (i + 1) + ' @@',
      ...a.slice(i, j).map((line) => '-' + line),
      ...b.slice(i, k).map((line) => '+' + line),
    ].join('\n') + '\n'
  )
}
export class FreshnessDeferralError extends Error {}

type MutationWatch = {
  root: string
  checkoutId: string
  mutated: boolean
  ignoreRunId?: string | undefined
}
const MAX_MUTATION_WATCHES = 256

export class FreshnessEvidenceCoordinator {
  // Keep overlap separate from the baseline so ordinary reports can be rechecked at T2.
  private readonly directoryWatches = new Map<string, MutationWatch>()
  private readonly revalidations = new Set<MutationWatch>()

  markMutation(root: string, sourceRunId?: string) {
    if (!this.directoryWatches.size && !this.revalidations.size) return
    const checkoutId = tryCheckoutId(root)
    for (const watch of [...this.directoryWatches.values(), ...this.revalidations]) {
      if (sourceRunId && sourceRunId === watch.ignoreRunId) continue
      if (!checkoutId || sameCheckoutOrPathOverlap(root, checkoutId, watch.root, watch.checkoutId))
        watch.mutated = true
    }
  }

  constructor(private readonly core: ConversationRuntimeCore) {}
  private get store() {
    return this.core.conversations.writes
  }
  async begin(
    run: AgentRun,
    cwd: string,
    entry: ReadOnlyGitAuditEntry | undefined,
    formal: boolean,
    signal: AbortSignal,
  ) {
    const writerActive = this.core.writes.checkoutWriterActive(run.sessionId)
    if (entry && writerActive) entry.concurrentWriteOverlapped = true
    if (!formal && !run.delegationId) return
    const { canonicalRoot, checkoutId } = workspaceIdentity(cwd)
    if (!entry)
      setBoundedMapEntry(this.directoryWatches, MAX_MUTATION_WATCHES, run.id, {
        root: canonicalRoot,
        checkoutId,
        mutated: writerActive,
      })
    try {
      const baseline = entry
        ? stamp(entry.baseline)
        : await directoryStamp(cwd, this.store.databaseFile(), signal)
      signal.throwIfAborted()
      const watch = !entry && this.directoryWatches.get(run.id)
      if (watch && this.core.writes.checkoutWriterActive(run.sessionId)) watch.mutated = true
      this.store.save({
        runId: run.id,
        checkoutId,
        formal,
        baseline: baseline ? JSON.stringify(baseline) : null,
        verified: false,
      })
    } catch (error) {
      this.directoryWatches.delete(run.id)
      throw error
    }
  }
  async complete(run: AgentRun, entry?: ReadOnlyGitAuditEntry) {
    const row = this.store.evidence(run.id)
    if (!row || row.completion) {
      this.directoryWatches.delete(run.id)
      return false
    }
    if (row.formal && run.nativeEffectsState === 'pending') return false
    const writerActive = this.core.writes.checkoutWriterActive(run.sessionId)
    const after =
      entry?.baseline?.status === 'captured'
        ? await captureReadOnlyGitSnapshot(entry.cwd).catch(() => undefined)
        : undefined
    if (entry && after) entry.completion = after
    const before = decode(row.baseline)
    const location = before?.tree.startsWith('dir:')
      ? this.core.writes.location(run.sessionId)
      : undefined
    const current = location
      ? await directoryStamp(location.cwd, this.store.databaseFile())
      : stamp(after)
    const overlap =
      writerActive ||
      entry?.concurrentWriteOverlapped ||
      // Eviction or restart cannot establish a writer-free start.
      (before?.tree.startsWith('dir:') && this.directoryWatches.get(run.id)?.mutated !== false) ||
      this.core.writes.checkoutWriterActive(run.sessionId)
    const verified = !!(
      before?.complete &&
      current?.complete &&
      !overlap &&
      digest(before) === digest(current)
    )
    this.store.save({
      runId: run.id,
      checkoutId: row.checkoutId,
      completion: JSON.stringify(current ?? null),
      verified,
    })
    this.directoryWatches.delete(run.id)
    return row.formal
  }
  private async watchedStamp(
    cwd: string,
    prior: string,
    checkout: ReturnType<typeof workspaceIdentity>,
    ignoreRunId: string | undefined,
    signal?: AbortSignal,
  ) {
    if (this.revalidations.size >= MAX_MUTATION_WATCHES)
      return { current: undefined, mutated: true }
    const watch: MutationWatch = {
      root: checkout.canonicalRoot,
      checkoutId: checkout.checkoutId,
      ignoreRunId,
      mutated: false,
    }
    this.revalidations.add(watch)
    try {
      const current = await currentStamp(cwd, decode(prior), this.store.databaseFile(), signal)
      signal?.throwIfAborted()
      return { current, mutated: watch.mutated }
    } finally {
      this.revalidations.delete(watch)
    }
  }
  async revalidate(id: string, cwd: string, signal: AbortSignal, dispatchRun?: AgentRun) {
    const row = this.store.evidence(id)
    if (!row?.verified || !row.completion) return false
    signal.throwIfAborted()
    // A reservation already makes evidence unsafe, even before the first disk write.
    // Pre-admission checks have no writer of their own to exclude.
    const sessionId = dispatchRun?.sessionId ?? this.core.conversations.findRun(id)?.sessionId
    const busy = () =>
      !sessionId || this.core.writes.checkoutWriterActive(sessionId, dispatchRun?.id)
    const checkout = workspaceIdentity(cwd)
    const capture = busy()
      ? undefined
      : await this.watchedStamp(cwd, row.completion, checkout, dispatchRun?.id, signal)
    const ok =
      !!capture?.current?.complete &&
      !capture.mutated &&
      !busy() &&
      row.checkoutId === checkout.checkoutId &&
      checkout.checkoutId === workspaceIdentity(cwd).checkoutId &&
      JSON.stringify(capture.current) === row.completion
    if (!ok) this.store.save({ runId: id, checkoutId: row.checkoutId, verified: false })
    return ok
  }
  async assertDispatch(
    run: AgentRun,
    cwd: string,
    prompt: AgentPromptEnvelope,
    signal: AbortSignal,
  ) {
    const source = run.delegationId ? this.store.autoWriteSource(run.id) : undefined
    const auth = prompt.collaborationAuthorization
    const review =
      source?.reviewId ??
      auth?.repairReviewRunId ??
      (auth?.stage === 'implement' || auth?.stage === 'repair'
        ? prompt.collaboration?.review?.runId
        : undefined)
    const synthesis = run.runPurpose === 'delegation_synthesis'
    const delivery =
      source?.deliveryId ??
      (synthesis && run.turnWriteAccess === 'write' && prompt.workspaceFreshness
        ? run.id
        : undefined)
    if (!review && !delivery) return undefined
    if (
      (!review || (await this.revalidate(review, cwd, signal, run))) &&
      (!delivery || (await this.revalidate(delivery, cwd, signal, run)))
    ) {
      // Skill preparation can yield again after the snapshot. Check synchronously
      // at native entry without repeating the snapshot or widening authorization.
      return () => {
        if (!this.core.writes.checkoutWriterActive(run.sessionId, run.id)) return
        const message = 'The workspace became busy before automatic editing.'
        if (!synthesis) throw new RunOperationConflictError(message)
        for (const id of new Set([review, delivery])) {
          if (!id) continue
          const row = this.store.evidence(id)
          if (row) this.store.save({ runId: id, checkoutId: row.checkoutId, verified: false })
        }
        if (run.turnWriteAccess === 'write') throw new FreshnessDeferralError(message)
      }
    }
    if (!synthesis) {
      throw new RunOperationConflictError(
        review
          ? 'Workspace review is stale or incomplete. Review the current checkout before editing.'
          : 'The evidence changed before automatic editing. Request a new review or explicit approval.',
      )
    }
    signal.throwIfAborted()
    this.narrow(run, cwd, prompt)
    return undefined
  }
  private narrowWriteAccess(run: AgentRun) {
    if (run.turnWriteAccess !== 'write') return
    this.store.narrowSynthesis(run.id)
    run.turnWriteAccess = 'read_only'
    if (this.store.owner(run.id)) {
      this.core.workspaceChanges?.discardUnstarted?.(run.id)
      this.core.writes.releaseUnstarted(run)
    }
  }
  narrow(run: AgentRun, cwd: string, prompt: AgentPromptEnvelope) {
    this.narrowWriteAccess(run)
    // A completed edit legitimately invalidates its own pre-edit review.
    // Preserve the result, but never authorize another automatic edit from it.
    const evidence = prompt.workspaceFreshness
    if (evidence)
      prompt.workspaceFreshness = {
        ...evidence,
        coverage: 'unknown',
        diff: '',
        reports: evidence.reports.map((r) => Object.assign({}, r, { verified: false })),
      }
    this.store.save({
      runId: run.id,
      checkoutId: workspaceIdentity(cwd).checkoutId,
      verified: false,
      delivery: JSON.stringify(prompt.workspaceFreshness ?? {}),
    })
  }
  private attachPartial(run: AgentRun, cwd: string, prompt: AgentPromptEnvelope) {
    if (run.turnWriteAccess !== 'write' || (!run.delegationId && run.roleId !== 'lead')) return
    const prior = this.store.previousPartial(run.sessionId, workspaceIdentity(cwd).checkoutId)
    if (!prior) return
    const paths: string[] = JSON.parse(prior.paths)
    const root = realpathSync(cwd)
    prompt.partialWritePaths = paths
      .map((path) => relative(root, join(prior.root, path)))
      .filter((path) => path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path))
      .map((path) => path.split(sep).join('/'))
  }
  async prepare(run: AgentRun, cwd: string, prompt: AgentPromptEnvelope, signal: AbortSignal) {
    const all =
      prompt.delegationResolutions ??
      (prompt.delegationResolution ? [prompt.delegationResolution] : [])
    const reports = all.filter((r) => r.capability === 'read_only' && r.status === 'completed')
    if (!reports.length) {
      this.attachPartial(run, cwd, prompt)
      return
    }
    const { data, current, checkout, results } = await this.inspect(
      run,
      cwd,
      reports.map((r) => ({ delegationId: r.delegationId, index: all.indexOf(r) })),
      signal,
    )
    signal.throwIfAborted()
    const verified =
      data.coverage === 'complete' && !data.writerActive && results.every((r) => r.verified)
    this.store.save({
      runId: run.id,
      checkoutId: checkout.checkoutId,
      completion: JSON.stringify(current ?? null),
      verified,
      delivery: JSON.stringify(data),
    })
    if (!verified && run.turnWriteAccess === 'write' && run.runPurpose === 'delegation_synthesis') {
      this.narrowWriteAccess(run)
    }
    this.attachPartial(run, cwd, prompt)
    prompt.workspaceFreshness = data
  }

  async inspect(
    run: AgentRun,
    cwd: string,
    reports: readonly { delegationId: string; index: number }[],
    signal?: AbortSignal,
  ) {
    signal?.throwIfAborted()
    const checkout = workspaceIdentity(cwd)
    const records = reports.map((r) => {
      const task = this.core.conversations.getRoleDelegation(r.delegationId)
      return {
        reportIndex: r.index,
        since: task?.createdAt,
        row: task?.specialistRunId ? this.store.evidence(task.specialistRunId) : undefined,
      }
    })
    // A completed Lead can still have background tools writing through its own lease.
    const liveRun = this.core.conversations.findRun(run.id) ?? run
    const ignoreRunId =
      liveRun.status === 'completed' || liveRun.dispatchPhase === 'ended' ? undefined : run.id
    const busyBeforeCapture = this.core.writes.checkoutWriterActive(run.sessionId, ignoreRunId)
    // One shared consumption check per batch. Never spawn recursive agent turns.
    const baseline = records.find((r) => r.row?.baseline)?.row?.baseline
    const { current, mutated } = baseline
      ? await this.watchedStamp(cwd, baseline, checkout, ignoreRunId, signal)
      : { current: undefined, mutated: false }
    const affected = new Set<string>()
    const writerActive =
      busyBeforeCapture ||
      mutated ||
      this.core.writes.checkoutWriterActive(run.sessionId, ignoreRunId)
    let coverage: WorkspaceFreshness['coverage'] = !current
      ? 'unknown'
      : current.complete
        ? 'complete'
        : 'partial'
    const results = records.map(({ reportIndex, row }) => {
      const before = decode(row?.baseline),
        after = decode(row?.completion)
      const duringReview = changed(before, after, affected)
      const afterReview = changed(after, current, affected)
      if (!before || !after || row?.checkoutId !== checkout.checkoutId) coverage = 'unknown'
      else if (
        (!before.complete ||
          !after.complete ||
          before.tree !== after.tree ||
          after.tree !== current?.tree) &&
        coverage !== 'unknown'
      )
        coverage = 'partial'
      return {
        reportIndex,
        duringReview,
        afterReview,
        // T2 may clear a provisional overlap for an ordinary report only when all
        // three complete observations match and the other writer has settled.
        verified: !!(
          row &&
          row.checkoutId === checkout.checkoutId &&
          before?.complete &&
          after?.complete &&
          current?.complete &&
          !writerActive &&
          !duringReview &&
          !afterReview
        ),
      }
    })
    const paths: WorkspaceFreshness['paths'][number][] = []
    let diff = ''
    const since = records.map((r) => r.since ?? run.createdAt).toSorted()[0]!
    const metadata = () => ({
      provenance: 'untrusted_workspace' as const,
      coverage,
      writerActive,
      reports: results,
      paths,
    })
    const deadlineAt = performance.now() + 4000
    for (const path of affected) {
      signal?.throwIfAborted()
      if (performance.now() >= deadlineAt) {
        if (coverage !== 'unknown') coverage = 'partial'
        break
      }
      if (paths.length === 16 || bytes(metadata()) + bytes(path) + 100 > 4096) {
        if (coverage !== 'unknown') coverage = 'partial'
        break
      }
      const hash = current?.entries.find((e) => e[0] === path)?.[2]
      const change =
        hash && this.store.recordedChange(run.sessionId, realpathSync(cwd), path, hash, since)
      paths.push({
        path,
        source: change ? (change.author === 'lead' ? 'lead' : 'writer') : 'external_or_unknown',
      })
      if (
        !change ||
        !this.core.workspaceChanges ||
        /(^|\/)(\.env|\.git|credentials|secrets?)(\.|\/|$)|\.(pem|key|p12)$/iu.test(path)
      ) {
        if (coverage !== 'unknown') coverage = 'partial'
        continue
      }
      const read = (side: 'before' | 'after') =>
        this.core
          .workspaceChanges!.readFile(
            { changeSetId: change.id, path, side },
            { remoteRestricted: true, signal, deadlineAt },
          )
          .catch(() => undefined)
      // oxlint-disable-next-line eslint/no-await-in-loop -- Keep at most one bounded pair of authorized previews resident.
      const [a, b] = await Promise.all([read('before'), read('after')])
      signal?.throwIfAborted()
      if (a?.status === 'available' && b?.status === 'available') {
        const next = diff + boundedDiff(path, a.file.content, b.file.content)
        if (bytes(next) <= 8160) {
          diff = next
          continue
        }
      }
      if (coverage !== 'unknown') coverage = 'partial'
    }
    signal?.throwIfAborted()
    const data = {
      ...metadata(),
      writerActive:
        writerActive || this.core.writes.checkoutWriterActive(run.sessionId, ignoreRunId),
      diff,
    }
    if (data.writerActive) for (const report of results) report.verified = false
    return { data, current, checkout, results }
  }
}
