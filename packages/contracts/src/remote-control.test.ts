import { describe, expect, it } from 'vitest'

import {
  auditRemoteRpcRequest,
  formatPairingCode,
  formatSasDisplay,
  parsePairingCode,
  REMOTE_ALLOWED_RPC_METHODS,
  remoteControlStatusSchema,
  validateRemoteRelayUrl,
  validateRemoteWorkspaceRelativePath,
} from './remote-control.js'
import { targetHostKeySchema } from './runtime-and-sessions.js'
import {
  remoteTerminalAccessModeSchema,
  remoteTerminalCapabilitiesSchema,
  terminalRemoteViewInputSchema,
  terminalRemoteViewResultSchema,
} from './terminal.js'
import { utilityRequestSchema } from './utility-protocol.js'

describe('validateRemoteRelayUrl', () => {
  it('accepts canonical wss:// URLs and defaults path to /v1', () => {
    const res = validateRemoteRelayUrl('wss://relay.example.com')
    expect(res).toEqual({
      ok: true,
      value: {
        normalizedUrl: 'wss://relay.example.com/v1',
        relayOrigin: 'wss://relay.example.com/v1',
        isLoopback: false,
      },
    })

    const withPath = validateRemoteRelayUrl('wss://relay.example.com:8443/custom/v1/')
    expect(withPath).toEqual({
      ok: true,
      value: {
        normalizedUrl: 'wss://relay.example.com:8443/custom/v1',
        relayOrigin: 'wss://relay.example.com:8443/custom/v1',
        isLoopback: false,
      },
    })
  })

  it('allows ws:// strictly for loopback addresses and rejects public ws:// or invalid URLs', () => {
    expect(validateRemoteRelayUrl('ws://127.0.0.1:8787/v1').ok).toBe(true)
    expect(validateRemoteRelayUrl('ws://localhost:8787').ok).toBe(true)
    expect(validateRemoteRelayUrl('ws://[::1]:8787/v1').ok).toBe(true)

    expect(validateRemoteRelayUrl('ws://relay.example.com/v1').ok).toBe(false)
    expect(validateRemoteRelayUrl('https://relay.example.com/v1').ok).toBe(false)
    expect(validateRemoteRelayUrl('wss://user:pass@relay.example.com/v1').ok).toBe(false)
    expect(validateRemoteRelayUrl('wss://relay.example.com/v1#frag').ok).toBe(false)
    expect(validateRemoteRelayUrl('wss://relay.example.com /v1').ok).toBe(false)
    expect(validateRemoteRelayUrl('').ok).toBe(false)
  })
})

describe('pairing code formatting & parsing', () => {
  it('parses unambiguous XXXX-NNNNNN codes and normalizes spacing/case', () => {
    expect(parsePairingCode('K7M4-381904')).toEqual({
      pairId: 'K7M4',
      pairPin: '381904',
      formatted: 'K7M4-381904',
    })
    expect(parsePairingCode('  k7m4 381904  ')).toEqual({
      pairId: 'K7M4',
      pairPin: '381904',
      formatted: formatPairingCode('k7m4', '381904'),
    })
    expect(formatSasDisplay('381904')).toBe('381 904')
  })

  it('rejects ambiguous characters and malformed codes', () => {
    expect(parsePairingCode('I234-123456')).toBeUndefined()
    expect(parsePairingCode('O234-123456')).toBeUndefined()
    expect(parsePairingCode('L234-123456')).toBeUndefined()
    expect(parsePairingCode('0234-123456')).toBeUndefined()
    expect(parsePairingCode('1234-123456')).toBeUndefined()
    expect(parsePairingCode('K7M4-12345')).toBeUndefined()
    expect(parsePairingCode('K7M4-12345A')).toBeUndefined()
  })
})

describe('auditRemoteRpcRequest & path security guards', () => {
  const connOwnerKey = '11111111-1111-4111-8111-111111111111'
  const spoofedOwnerKey = '99999999-9999-4999-8999-999999999999'
  const requestId = '22222222-2222-4222-8222-222222222222'
  const sessionId = '33333333-3333-4333-8333-333333333333'

  it('rejects non-UUID connOwnerKey and non-whitelisted methods', () => {
    expect(
      auditRemoteRpcRequest('project-catalog.get.request', {}, 'deadbeef0123456789abcdef01234567')
        .ok,
    ).toBe(false)

    const blocked = [
      'terminal.snapshot.request',
      'terminal.subscribe.request',
      'project-scripts.save.request',
      'project-scripts.delete.request',
      'project-scripts.reorder.request',
      'runtime-preparation.path.update.request',
      'runtime-preparation.enabled.set.request',
      'runtime-preparation.path.reset.request',
      'default-session-settings.save.request',
      'project-catalog.add.request',
      'conversation.input.release-owner.request',
      'provider-usage.release-owner.request',
      'appearance.update.request',
      'locale.update.request',
      'updates.check.request',
    ]
    for (const method of blocked) {
      expect(REMOTE_ALLOWED_RPC_METHODS.has(method)).toBe(false)
      expect(auditRemoteRpcRequest(method, {}, connOwnerKey).ok).toBe(false)
    }

    const allowedSidebarParity = [
      'session.delete.prepare.request',
      'session.delete.confirm.request',
      'project-session-defaults.get.request',
      'project-session-defaults.save.request',
      'project-session-defaults.reset.request',
      'project-catalog.rename.request',
      'project-catalog.archive.request',
      'project-catalog.restore.request',
      'workspace-archive.prepare.request',
      'workspace-archive.read.request',
      'workspace-archive.cancel.request',
      'native-session.resolve.request',
    ]
    for (const method of allowedSidebarParity) {
      expect(REMOTE_ALLOWED_RPC_METHODS.has(method)).toBe(true)
    }

    expect(targetHostKeySchema.safeParse('local').success).toBe(true)
    expect(targetHostKeySchema.safeParse('remote:0123456789abcdef0123456789abcdef').success).toBe(
      true,
    )
    expect(targetHostKeySchema.safeParse('remote:UPPERCASE').success).toBe(false)
    expect(targetHostKeySchema.safeParse('other').success).toBe(false)
  })

  it('blocks absolute, traversal, URL-encoded, query, and sensitive paths across all file/diff/comment RPCs', () => {
    const forbiddenPaths = [
      '/etc/passwd',
      'file:///etc/passwd',
      'C:\\Windows\\System32\\cmd.exe',
      '\\\\server\\share\\secret.txt',
      '~/.ssh/id_ed25519',
      '../outside.txt',
      'src/../../outside.txt',
      '.env',
      '.env.local',
      'apps/desktop/.env.production',
      '.git/config',
      '.git/hooks/pre-commit',
      'certs/server.pem',
      'keys/id_ed25519',
      'config/auth.json',
      '.npmrc',
      '.ssh%2fdiagram.png',
      'keys%2fid_ed25519?.png',
      'docs/a.png#frag',
    ]
    for (const badPath of forbiddenPaths) {
      expect(validateRemoteWorkspaceRelativePath(badPath).ok).toBe(false)
      for (const method of [
        'project-file.read.request',
        'project-image.read.request',
        'working-tree-diff.file-read.request',
        'session-diff.file-read.request',
        'workspace-changes.file-read.request',
        'workspace-changes.undo.request',
      ]) {
        expect(
          auditRemoteRpcRequest(method, { input: { sessionId, path: badPath } }, connOwnerKey).ok,
        ).toBe(false)
      }
      expect(
        auditRemoteRpcRequest(
          'comment-draft.save.request',
          {
            input: {
              mode: 'create',
              sessionId,
              commentId: requestId,
              expectedCommentsRevision: 0,
              body: 'leak',
              anchor: { type: 'file', path: badPath },
            },
          },
          connOwnerKey,
        ).ok,
      ).toBe(false)
    }

    const okFile = auditRemoteRpcRequest(
      'project-file.read.request',
      { input: { sessionId, path: './src/app/index.ts' } },
      connOwnerKey,
    )
    expect(okFile).toEqual({
      ok: true,
      payload: {
        input: {
          sessionId,
          path: 'src/app/index.ts',
          workspaceOnly: true,
        },
      },
    })
    if (!okFile.ok) throw new Error('Expected okFile to succeed')
    expect(
      utilityRequestSchema.safeParse({
        type: 'project-file.read.request',
        requestId,
        ...okFile.payload,
      }).success,
    ).toBe(true)
  })

  it('allows paired Full access session operations and project-default saves', () => {
    expect(
      auditRemoteRpcRequest(
        'session.create.request',
        { input: { settings: { permissionMode: 'full' }, confirmedFullAccess: true } },
        connOwnerKey,
      ).ok,
    ).toBe(true)
    expect(
      auditRemoteRpcRequest(
        'session.create.request',
        { input: { settings: { permissionMode: 'ask' }, saveAsProjectDefaults: true } },
        connOwnerKey,
      ).ok,
    ).toBe(true)
    expect(
      auditRemoteRpcRequest(
        'session.fork.request',
        { input: { action: 'create', confirmedFullAccessAgents: ['codex'] } },
        connOwnerKey,
      ).ok,
    ).toBe(true)
    expect(
      auditRemoteRpcRequest(
        'session-checkpoints.restore-and-fork.request',
        { input: { confirmedFullAccessAgents: ['claude'] } },
        connOwnerKey,
      ).ok,
    ).toBe(true)
    expect(
      auditRemoteRpcRequest(
        'session-permission.save.request',
        { input: { mode: 'full', confirmedFullAccess: true } },
        connOwnerKey,
      ).ok,
    ).toBe(true)
    expect(
      auditRemoteRpcRequest(
        'session-settings.save.request',
        { input: { settings: { lead: { permissionMode: 'full' }, roles: [] } } },
        connOwnerKey,
      ).ok,
    ).toBe(true)
  })

  it('allows explicit remote worktree disposition ("remove" or "keep"), defaults omitted disposition to "keep", and binds ownerKey/ownerId', () => {
    const removed = auditRemoteRpcRequest(
      'session.archive.request',
      { input: { sessionId, worktreeDisposition: 'remove' } },
      connOwnerKey,
    )
    expect(removed).toEqual({
      ok: true,
      payload: { input: { sessionId, worktreeDisposition: 'remove' } },
    })

    const archived = auditRemoteRpcRequest(
      'session.archive.request',
      { input: { sessionId } },
      connOwnerKey,
    )
    expect(archived).toEqual({
      ok: true,
      payload: { input: { sessionId, worktreeDisposition: 'keep' } },
    })
    if (!archived.ok) throw new Error('Expected archived to succeed')
    expect(
      utilityRequestSchema.safeParse({
        type: 'session.archive.request',
        requestId,
        ...archived.payload,
      }).success,
    ).toBe(true)

    const imgWrite = auditRemoteRpcRequest(
      'conversation.image.write.request',
      { ownerKey: spoofedOwnerKey, input: { sessionId } },
      connOwnerKey,
    )
    expect(imgWrite).toEqual({
      ok: true,
      payload: { ownerKey: connOwnerKey, input: { sessionId } },
    })

    const usageRefresh = auditRemoteRpcRequest(
      'provider-usage.refresh.request',
      { input: { ownerId: spoofedOwnerKey, provider: 'codex', requestId } },
      connOwnerKey,
    )
    expect(usageRefresh).toEqual({
      ok: true,
      payload: {
        input: { ownerId: connOwnerKey, provider: 'codex', requestId },
      },
    })
    if (!usageRefresh.ok) throw new Error('Expected usageRefresh to succeed')
    expect(
      utilityRequestSchema.safeParse({
        type: 'provider-usage.refresh.request',
        requestId,
        ...usageRefresh.payload,
      }).success,
    ).toBe(true)

    const usageGet = auditRemoteRpcRequest(
      'provider-usage.get.request',
      { input: { provider: 'codex' } },
      connOwnerKey,
    )
    expect(usageGet).toEqual({
      ok: true,
      payload: { input: { provider: 'codex' } },
    })
    if (!usageGet.ok) throw new Error('Expected usageGet to succeed')
    expect(
      utilityRequestSchema.safeParse({
        type: 'provider-usage.get.request',
        requestId,
        ...usageGet.payload,
      }).success,
    ).toBe(true)
  })

  it('validates remote terminal Module 1 & 2 contracts, allowlist methods, and 48 KiB result budget', () => {
    expect(REMOTE_ALLOWED_RPC_METHODS.has('terminal.capabilities.request')).toBe(true)
    expect(REMOTE_ALLOWED_RPC_METHODS.has('terminal.remote-view.request')).toBe(true)
    expect(REMOTE_ALLOWED_RPC_METHODS.has('terminal.claim-control.request')).toBe(true)
    expect(REMOTE_ALLOWED_RPC_METHODS.has('terminal.create.request')).toBe(true)
    expect(REMOTE_ALLOWED_RPC_METHODS.has('terminal.write.request')).toBe(true)
    expect(REMOTE_ALLOWED_RPC_METHODS.has('terminal.resize.request')).toBe(true)
    expect(REMOTE_ALLOWED_RPC_METHODS.has('terminal.close.request')).toBe(true)
    expect(REMOTE_ALLOWED_RPC_METHODS.has('project-scripts.run.request')).toBe(true)
    expect(REMOTE_ALLOWED_RPC_METHODS.has('terminal.snapshot.request')).toBe(false)

    expect(remoteTerminalAccessModeSchema.parse('off')).toBe('off')
    expect(remoteTerminalAccessModeSchema.parse('readonly')).toBe('readonly')
    expect(remoteTerminalAccessModeSchema.parse('interactive')).toBe('interactive')
    expect(remoteTerminalAccessModeSchema.safeParse('admin').success).toBe(false)

    expect(
      remoteTerminalCapabilitiesSchema.safeParse({
        version: 1,
        access: 'readonly',
        canView: true,
        canControl: false,
        canRunSavedScripts: false,
      }).success,
    ).toBe(true)

    const projectId = '11111111-1111-4111-8111-111111111111'
    const terminalId = '22222222-2222-4222-8222-222222222222'
    const baseTerminal = {
      id: terminalId,
      projectId,
      index: 1,
      title: 'vitest',
      shell: 'zsh',
      cwd: '.',
      state: 'running' as const,
      hasActiveChild: false,
      childCount: 0,
      cols: 80,
      rows: 24,
      seq: 5,
      inputEpoch: 1,
      inputModes: { bracketedPaste: false, applicationCursor: false },
    }

    expect(
      terminalRemoteViewInputSchema.safeParse({
        projectId,
        terminalId,
        expectedInputEpoch: 1,
        expectedCols: 80,
        expectedRows: 24,
        fromSeq: 2,
      }).success,
    ).toBe(true)

    expect(
      terminalRemoteViewResultSchema.safeParse({
        kind: 'unchanged',
        terminal: baseTerminal,
        seq: 5,
      }).success,
    ).toBe(true)

    expect(
      terminalRemoteViewResultSchema.safeParse({
        kind: 'delta',
        terminal: baseTerminal,
        fromSeq: 2,
        toSeq: 5,
        hasMore: true,
        chunks: [{ seq: 3, previousSeq: 2, data: 'hello\r\n' }],
      }).success,
    ).toBe(true)

    expect(
      terminalRemoteViewResultSchema.safeParse({
        kind: 'delta',
        terminal: baseTerminal,
        fromSeq: 2,
        toSeq: 5,
        hasMore: false,
        chunks: [{ seq: 3, previousSeq: 2, data: 'x'.repeat(50 * 1024) }],
      }).success,
    ).toBe(false)

    expect(
      terminalRemoteViewResultSchema.safeParse({
        kind: 'snapshot',
        terminal: baseTerminal,
        snapshotVersion: 1,
        seq: 5,
        cols: 80,
        rows: 24,
        offset: 0,
        totalBytes: 12,
        text: 'hello world\n',
        nextOffset: null,
        inputModes: { bracketedPaste: false, applicationCursor: false },
      }).success,
    ).toBe(true)

    expect(
      terminalRemoteViewResultSchema.safeParse({
        kind: 'snapshot',
        terminal: baseTerminal,
        snapshotVersion: 5,
        seq: 5,
        cols: 80,
        rows: 24,
        offset: 0,
        totalBytes: 60 * 1024,
        text: 'y'.repeat(50 * 1024),
        nextOffset: null,
        inputModes: { bracketedPaste: false, applicationCursor: false },
      }).success,
    ).toBe(false)

    expect(
      remoteControlStatusSchema.safeParse({
        relayConfigured: false,
        hasRelayToken: false,
        relayConnected: false,
        hostEnabled: false,
        terminalAccess: 'readonly',
        hostDeviceId: 'a'.repeat(32),
        hostDeviceName: 'Studio',
        hostPlatform: 'darwin',
        authorizedClients: [],
        addedHosts: [],
        activeHost: {
          hostKey: 'local',
          kind: 'local',
          hostPlatform: 'darwin',
          connectionState: 'connected',
        },
      }).success,
    ).toBe(true)
  })
})
