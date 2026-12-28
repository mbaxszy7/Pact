// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  ConversationPatch,
  DesktopBridge,
  NativePermissionRequest,
  RpcResult,
  SessionCatalogChange,
  SessionCheckpoint,
  SessionCheckpointRestorePreview,
  SessionCheckpointRestoreResult,
  SessionForkOperation,
  SessionForkPrepared,
} from '@pact/contracts'

import { defaultBuiltInSessionAdvisorRole } from '@pact/contracts'

import type { SessionForkOpening } from './SessionFork'

import { CheckpointRestoreModal } from './CheckpointRestoreModal'

const showDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'showModal')
const closeDescriptor = Object.getOwnPropertyDescriptor(HTMLDialogElement.prototype, 'close')

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = true
    },
  })
  Object.defineProperty(HTMLDialogElement.prototype, 'close', {
    configurable: true,
    value(this: HTMLDialogElement) {
      this.open = false
    },
  })
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  for (const [name, descriptor] of [
    ['showModal', showDescriptor],
    ['close', closeDescriptor],
  ] as const) {
    if (descriptor) Object.defineProperty(HTMLDialogElement.prototype, name, descriptor)
    else Reflect.deleteProperty(HTMLDialogElement.prototype, name)
  }
})

function makeCheckpoint(
  sessionId: string,
  projectId: string,
  overrides: Partial<SessionCheckpoint> = {},
): SessionCheckpoint {
  const sequence = overrides.sequence ?? 2
  return {
    id: overrides.id ?? crypto.randomUUID(),
    sessionId,
    projectId,
    runId: overrides.runId ?? crypto.randomUUID(),
    sequence,
    kind: overrides.kind ?? 'turn_settled',
    refName: `refs/pact/checkpoints/${sessionId}/${sequence}`,
    commitOid: 'a'.repeat(40),
    treeOid: 'b'.repeat(40),
    headCommitOid: 'c'.repeat(40),
    pinned: false,
    sourceCheckpointId: null,
    createdAt: '2026-11-30T00:00:00.000Z',
    ...overrides,
  }
}

function makeModalFixture() {
  const projectId = crypto.randomUUID()
  const sessionId = crypto.randomUUID()
  const forkedSessionId = crypto.randomUUID()
  const targetMessageId = crypto.randomUUID()
  const checkpoint = makeCheckpoint(sessionId, projectId, { sequence: 2, kind: 'turn_settled' })
  const protective = makeCheckpoint(sessionId, projectId, {
    sequence: 3,
    kind: 'protective_restore',
    sourceCheckpointId: checkpoint.id,
  })
  const timestamp = '2026-11-30T00:00:00.000Z'

  const preview: SessionCheckpointRestorePreview = {
    checkpoint,
    liveTreeOid: 'd'.repeat(40),
    alreadyMatches: false,
    fileCount: 2,
    modifiedCount: 1,
    restoredCount: 0,
    deletedCount: 1,
    files: [
      {
        path: 'src/auth/refresh-lock.ts',
        previousPath: null,
        action: 'modify',
        additions: 4,
        deletions: 2,
      },
      {
        path: 'src/http/backoff-timer.ts',
        previousPath: null,
        action: 'delete',
        additions: 0,
        deletions: 12,
      },
    ],
    truncated: false,
    nativeContextPolicy: 'workspace_files_only',
    notice: 'A safety snapshot will be saved first.',
    blockers: [],
    targetAnchor: {
      agentId: 'claude',
      createdAt: timestamp,
      preview: 'Added a single-flight refresh lock in refresh-lock.ts',
      messageId: targetMessageId,
    },
    forkEligibility: {
      eligible: true,
      reason: null,
      targetMessageId,
      sourceRevision: 'src-rev-1',
      messageRevision: 4,
      settingsRevision: 2,
      fullAccessAgents: ['codex'],
    },
  }

  const restoreResult: SessionCheckpointRestoreResult = {
    restoredCheckpoint: checkpoint,
    protectiveCheckpoint: protective,
    appliedFileCount: 2,
    nativeContextPolicy: 'workspace_files_only',
    notice: 'Restored 2 files.',
  }

  const forkChange: SessionCatalogChange = {
    kind: 'change',
    revision: 9,
    session: {
      id: forkedSessionId,
      projectId,
      title: 'Forked session',
      titleSource: 'local',
      status: 'idle',
      activity: { state: 'idle' },
      hasUnread: false,
      settings: {
        lead: {
          agentId: 'claude',
          model: 'claude-opus-4-6',
          effort: 'high',
          permissionMode: 'ask',
        },
        roles: [defaultBuiltInSessionAdvisorRole('codex', { model: 'gpt-5.4', effort: 'high' })],
      },
      settingsRevision: 2,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  }

  const prepared: SessionForkPrepared = {
    sourceSessionId: sessionId,
    messageId: targetMessageId,
    messageRevision: 4,
    settingsRevision: 2,
    sourceRevision: 'src-rev-1',
    sequence: 2,
    preview: 'Added a single-flight refresh lock in refresh-lock.ts',
    settings: forkChange.session.settings,
    worktreeFork: {
      available: false,
      unavailableReason: 'no_code_changes',
      checkpointId: null,
      activeWorktreeCount: 0,
    },
  }

  const makeOperation = (
    operationId: string,
    ready: boolean,
    revision: number,
  ): SessionForkOperation => ({
    id: operationId,
    sourceSessionId: sessionId,
    sourceMessageId: targetMessageId,
    sourceSequence: 2,
    sessionId: forkedSessionId,
    revision,
    ready,
    sides: [
      {
        agentId: 'claude',
        state: ready ? 'ready' : 'prepared',
        nativeSessionId: ready ? 'claude-fork-1' : undefined,
        canInitialize: !ready,
        canContinue: ready,
      },
      {
        agentId: 'codex',
        state: ready ? 'ready' : 'prepared',
        nativeSessionId: ready ? 'codex-fork-1' : undefined,
        canInitialize: !ready,
        canContinue: ready,
      },
    ],
  })

  const makePatch = (overrides: Partial<ConversationPatch> = {}): ConversationPatch => ({
    version: 'conversation-patch-v1',
    sessionId: forkedSessionId,
    observation: { incarnation: crypto.randomUUID(), sequence: 1 },
    session: forkChange.session,
    messages: [],
    runs: [],
    activities: [],
    activityStates: [],
    ...overrides,
  })

  let conversationListener: Parameters<DesktopBridge['onConversationChanged']>[0] | undefined
  const onConversationChanged: DesktopBridge['onConversationChanged'] = (listener) => {
    conversationListener = listener
    return () => {
      if (conversationListener === listener) conversationListener = undefined
    }
  }

  const opening: SessionForkOpening = {
    selectionEpoch: 42,
    openingId: 'opening-42',
  }
  const onForkStarted = vi.fn<() => SessionForkOpening>(() => opening)
  const onForkCreated =
    vi.fn<(change: SessionCatalogChange, enter: boolean, opening?: SessionForkOpening) => void>()
  const onRestored = vi.fn<(result: SessionCheckpointRestoreResult) => void>()
  const onClose = vi.fn<() => void>()
  const onSwitchTarget = vi.fn<() => void>()

  return {
    sessionId,
    forkedSessionId,
    checkpoint,
    protective,
    preview,
    restoreResult,
    forkChange,
    prepared,
    makeOperation,
    makePatch,
    opening,
    onForkStarted,
    onForkCreated,
    onRestored,
    onClose,
    onSwitchTarget,
    onConversationChanged,
    emitPatch: (patch: ConversationPatch) => conversationListener?.(patch),
  }
}

describe('CheckpointRestoreModal', () => {
  type RestoreAndForkFn = NonNullable<DesktopBridge['restoreAndForkSessionCheckpoint']>
  type PreviewRestoreFn = NonNullable<DesktopBridge['previewSessionCheckpointRestore']>

  it('passes captured opening to onForkCreated on synchronous ready:true Restore & fork (Critical #1)', async () => {
    const f = makeModalFixture()
    const restoreAndFork = vi.fn<RestoreAndForkFn>(async (input) => ({
      ok: true,
      value: {
        restoreResult: f.restoreResult,
        fork: {
          status: 'created',
          change: f.forkChange,
          operation: f.makeOperation(input.operationId, true, 1),
        },
      },
    }))
    const forkSession = vi.fn<DesktopBridge['forkSession']>(async () => ({
      ok: true,
      value: { kind: 'state', operation: null },
    }))
    vi.stubGlobal('pact', {
      previewSessionCheckpointRestore: vi.fn<PreviewRestoreFn>(async () => ({
        ok: true,
        value: f.preview,
      })),
      restoreAndForkSessionCheckpoint: restoreAndFork,
      forkSession,
      onConversationChanged: f.onConversationChanged,
    })

    render(
      <CheckpointRestoreModal
        request={{ sessionId: f.sessionId, checkpointId: f.checkpoint.id }}
        onClose={f.onClose}
        onRestored={f.onRestored}
        onSwitchTarget={f.onSwitchTarget}
        onForkStarted={f.onForkStarted}
        onForkCreated={f.onForkCreated}
      />,
    )

    // Real target anchor quote is displayed; zero Turn 1/2 numbering.
    await screen.findByText(/Added a single-flight refresh lock/u)
    expect(screen.queryByText(/Turn \d/u)).toBeNull()

    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Restore & fork' }))

    await waitFor(() => expect(f.onClose).toHaveBeenCalledTimes(1))
    expect(f.onForkStarted).toHaveBeenCalledTimes(1)
    expect(f.onRestored).toHaveBeenCalledWith(f.restoreResult)
    expect(f.onForkCreated).toHaveBeenNthCalledWith(1, f.forkChange, false, f.opening)
    expect(f.onForkCreated).toHaveBeenNthCalledWith(2, f.forkChange, true, f.opening)
  })

  it('subscribes unconditionally, handles early ready patch before IPC returns, and unlocks pendingNativeInteractions (High #2)', async () => {
    const f = makeModalFixture()
    const pendingCreate =
      Promise.withResolvers<
        RpcResult<Awaited<ReturnType<RestoreAndForkFn>> extends RpcResult<infer T> ? T : never>
      >()
    let capturedOpId = ''

    const restoreAndFork = vi.fn<RestoreAndForkFn>((input) => {
      capturedOpId = input.operationId
      return pendingCreate.promise
    })
    const respondNativePermission = vi.fn<DesktopBridge['respondNativePermission']>(async () => ({
      ok: true,
      value: f.makePatch(),
    }))
    const readNativeInput = vi.fn<DesktopBridge['readNativeInput']>(async () => ({
      ok: true,
      value: {
        kind: 'approval',
        title: 'Allow workspace tool',
        detail: 'Read project metadata',
        actions: [
          { id: 'allow', label: 'Allow once', kind: 'allow' },
          { id: 'deny', label: 'Deny', kind: 'decline' },
        ],
      },
    }))
    const forkSession = vi.fn<DesktopBridge['forkSession']>(async () => ({
      ok: true,
      value: { kind: 'state', operation: null },
    }))
    vi.stubGlobal('pact', {
      previewSessionCheckpointRestore: vi.fn<PreviewRestoreFn>(async () => ({
        ok: true,
        value: f.preview,
      })),
      restoreAndForkSessionCheckpoint: restoreAndFork,
      forkSession,
      readNativeInput,
      respondNativePermission,
      onConversationChanged: f.onConversationChanged,
    })

    render(
      <CheckpointRestoreModal
        request={{ sessionId: f.sessionId, checkpointId: f.checkpoint.id }}
        onClose={f.onClose}
        onRestored={f.onRestored}
        onSwitchTarget={f.onSwitchTarget}
        onForkStarted={f.onForkStarted}
        onForkCreated={f.onForkCreated}
      />,
    )

    await screen.findByText(/Added a single-flight refresh lock/u)
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Restore & fork' }))

    await waitFor(() => expect(capturedOpId).not.toBe(''))

    // Resolve restoreAndFork with working (prepared) operation first.
    await act(async () => {
      pendingCreate.resolve({
        ok: true,
        value: {
          restoreResult: f.restoreResult,
          fork: {
            status: 'created',
            change: f.forkChange,
            operation: f.makeOperation(capturedOpId, false, 1),
          },
        },
      })
    })
    await screen.findByText(/Finishing native fork/u)
    expect(f.onClose).not.toHaveBeenCalled()

    // Emit pending native permission interaction during fork init; modal must render and respond.
    const permissionRequest: NativePermissionRequest = {
      id: 'perm-1',
      operationId: capturedOpId,
      kind: 'approval',
      title: 'Allow workspace tool',
      detail: 'Read project metadata',
      createdAt: '2026-11-30T00:00:00.000Z',
    }
    act(() => {
      f.emitPatch(
        f.makePatch({
          forkOperation: f.makeOperation(capturedOpId, false, 2),
          pendingNativeInteractions: [
            {
              agentId: 'claude',
              bindingGeneration: 1,
              executorId: 'exec-1',
              request: permissionRequest,
            },
          ],
        }),
      )
    })

    const allowButton = await screen.findByRole('button', { name: 'Allow once' })
    fireEvent.click(allowButton)
    await waitFor(() =>
      expect(respondNativePermission).toHaveBeenCalledWith({
        operationId: capturedOpId,
        permissionId: 'perm-1',
        decision: 'allow',
      }),
    )

    // Now emit ready:true patch -> must pass captured opening and close.
    act(() => {
      f.emitPatch(
        f.makePatch({
          forkOperation: f.makeOperation(capturedOpId, true, 3),
          pendingNativeInteractions: [],
        }),
      )
    })

    await waitFor(() => expect(f.onClose).toHaveBeenCalledTimes(1))
    expect(f.onForkCreated).toHaveBeenLastCalledWith(f.forkChange, true, f.opening)
  })

  it('reuses operationId across TIMEOUT/IPC Retry fork failures and converges via forkSession read (Critical #1 + High #2)', async () => {
    const f = makeModalFixture()
    const restoreAndFork = vi.fn<RestoreAndForkFn>(async () => ({
      ok: true,
      value: {
        restoreResult: f.restoreResult,
        fork: {
          status: 'failed',
          error: { code: 'TIMEOUT', message: 'Fork timed out' },
        },
      },
    }))

    const seenCreateOpIds: string[] = []
    let createCalls = 0
    const forkSession = vi.fn<DesktopBridge['forkSession']>(async (input) => {
      if (input.action === 'prepare') {
        return { ok: true, value: { kind: 'prepared', prepared: f.prepared } }
      }
      if (input.action === 'create') {
        createCalls += 1
        seenCreateOpIds.push(input.operationId)
        if (createCalls === 1) {
          return { ok: false, error: { code: 'TIMEOUT', message: 'IPC timed out' } }
        }
        // Return prepared (working) op; post-create read will deliver ready:true!
        return {
          ok: true,
          value: {
            kind: 'created',
            change: f.forkChange,
            operation: f.makeOperation(input.operationId, false, 1),
          },
        }
      }
      // action === 'read' returns ready:true (simulating patch lost before subscription or fast completion).
      return {
        ok: true,
        value: {
          kind: 'state',
          operation: f.makeOperation(seenCreateOpIds.at(-1)!, true, 2),
        },
      }
    })

    vi.stubGlobal('pact', {
      previewSessionCheckpointRestore: vi.fn<PreviewRestoreFn>(async () => ({
        ok: true,
        value: f.preview,
      })),
      restoreAndForkSessionCheckpoint: restoreAndFork,
      forkSession,
      onConversationChanged: f.onConversationChanged,
    })

    render(
      <CheckpointRestoreModal
        request={{ sessionId: f.sessionId, checkpointId: f.checkpoint.id }}
        onClose={f.onClose}
        onRestored={f.onRestored}
        onSwitchTarget={f.onSwitchTarget}
        onForkStarted={f.onForkStarted}
        onForkCreated={f.onForkCreated}
      />,
    )

    await screen.findByText(/Added a single-flight refresh lock/u)
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Restore & fork' }))

    // Partial failure 3-button recovery UI appears.
    await screen.findByText(/Files were restored, but forking failed/u)
    expect(screen.getByRole('button', { name: 'Stay here' })).toBeDefined()
    expect(screen.getByRole('button', { name: 'Undo restore' })).toBeDefined()

    // 1st Retry fork returns TIMEOUT -> operationId must be preserved!
    fireEvent.click(screen.getByRole('button', { name: 'Retry fork' }))
    await screen.findByText('IPC timed out')

    // 2nd Retry fork must reuse the EXACT same operationId and converge via forkSession({ action: 'read' }).
    fireEvent.click(screen.getByRole('button', { name: 'Retry fork' }))
    await waitFor(() => expect(f.onClose).toHaveBeenCalledTimes(1))

    expect(seenCreateOpIds).toHaveLength(2)
    expect(seenCreateOpIds[0]).toBe(seenCreateOpIds[1])
    expect(f.onForkCreated).toHaveBeenLastCalledWith(f.forkChange, true, f.opening)
  })

  it('does not close early when ready:true patch arrives before restoreAndFork IPC resolves', async () => {
    const f = makeModalFixture()
    const pendingCreate =
      Promise.withResolvers<
        RpcResult<Awaited<ReturnType<RestoreAndForkFn>> extends RpcResult<infer T> ? T : never>
      >()
    let capturedOpId = ''
    vi.stubGlobal('pact', {
      previewSessionCheckpointRestore: vi.fn<PreviewRestoreFn>(async () => ({
        ok: true,
        value: f.preview,
      })),
      restoreAndForkSessionCheckpoint: vi.fn<RestoreAndForkFn>((input) => {
        capturedOpId = input.operationId
        return pendingCreate.promise
      }),
      forkSession: vi.fn<DesktopBridge['forkSession']>(async () => ({
        ok: true,
        value: { kind: 'state', operation: null },
      })),
      onConversationChanged: f.onConversationChanged,
    })

    render(
      <CheckpointRestoreModal
        request={{ sessionId: f.sessionId, checkpointId: f.checkpoint.id }}
        onClose={f.onClose}
        onRestored={f.onRestored}
        onSwitchTarget={f.onSwitchTarget}
        onForkStarted={f.onForkStarted}
        onForkCreated={f.onForkCreated}
      />,
    )

    await screen.findByText(/Added a single-flight refresh lock/u)
    fireEvent.click(screen.getByRole('checkbox'))
    fireEvent.click(screen.getByRole('button', { name: 'Restore & fork' }))
    await waitFor(() => expect(capturedOpId).not.toBe(''))

    // Fast native fork emits ready:true (rev 2) BEFORE IPC response (rev 1) returns.
    act(() => {
      f.emitPatch(
        f.makePatch({
          forkOperation: f.makeOperation(capturedOpId, true, 2),
        }),
      )
    })
    expect(f.onClose).not.toHaveBeenCalled()

    await act(async () => {
      pendingCreate.resolve({
        ok: true,
        value: {
          restoreResult: f.restoreResult,
          fork: {
            status: 'created',
            change: f.forkChange,
            operation: f.makeOperation(capturedOpId, false, 1),
          },
        },
      })
    })

    await waitFor(() => expect(f.onClose).toHaveBeenCalledTimes(1))
    expect(f.onForkCreated).toHaveBeenLastCalledWith(f.forkChange, true, f.opening)
  })
})
