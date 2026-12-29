import { describe, expect, it } from 'vitest'

import {
  getProjectImageResidentBytes,
  isConnectionBoundProjectImage,
  projectImageSchema,
  remoteProjectImageWireSchema,
  utilityProjectImageSchema,
} from './project-preview-contracts.js'
import {
  auditRemoteRpcRequest,
  clientEnvironmentSchema,
  formatPairingCode,
  formatSasDisplay,
  isRemoteSensitivePath,
  parsePairingCode,
  RELAY_BROWSER_AUTH_SUBPROTOCOL,
  REMOTE_ALLOWED_RPC_METHODS,
  REMOTE_PROJECT_IMAGE_CHUNK_BYTES,
  REMOTE_PROTOCOL_VERSION,
  REMOTE_RELAY_WIRE_VERSION,
  remoteAuthorizedClientSchema,
  remoteClientPlatformSchema,
  remoteControlStatusSchema,
  remoteHostPlatformSchema,
  remotePairHandshakeMessageSchema,
  remoteProjectImageChunkInputSchema,
  remoteProjectImageChunkResultSchema,
  remoteRelayClientAuthMessageSchema,
  remoteRelayVersionMismatch,
  remoteVersionMismatch,
  validateRemoteProjectPreviewPath,
  validateRemoteRelayUrl,
  validateRemoteWorkspaceRelativePath,
  workspaceTargetSchema,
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

describe('remote protocol version separation & error codes', () => {
  it('separates relay wire version checks from peer E2EE protocol version checks', () => {
    expect(REMOTE_RELAY_WIRE_VERSION).toBe(3)
    expect(REMOTE_PROTOCOL_VERSION).toBe(6)
    expect(remoteVersionMismatch({ version: 5 })).toBe(true)
    expect(remoteVersionMismatch({ version: 4 })).toBe(true)
    expect(remoteVersionMismatch({ version: 3 })).toBe(true)
    expect(
      remoteRelayVersionMismatch({ type: 'relay.challenge', version: REMOTE_RELAY_WIRE_VERSION }),
    ).toBe(false)
    expect(remoteRelayVersionMismatch({ type: 'relay.challenge', version: 2 })).toBe(true)
    expect(
      remoteRelayVersionMismatch({ type: 'relay.challenge', version: REMOTE_PROTOCOL_VERSION }),
    ).toBe(true)
    expect(remoteRelayVersionMismatch({ type: 'relay.challenge', version: 1 })).toBe(true)
    expect(remoteRelayVersionMismatch({ type: 'relay.error', version: 1 })).toBe(false)
    expect(remoteRelayVersionMismatch({ version: 1 })).toBe(false)
    expect(remoteVersionMismatch({ version: REMOTE_PROTOCOL_VERSION })).toBe(false)
    expect(remoteVersionMismatch({ version: REMOTE_RELAY_WIRE_VERSION })).toBe(true)

    expect(
      remoteControlStatusSchema.safeParse({
        relayConfigured: true,
        relayUrl: 'wss://relay.example.com/v1',
        hasRelayToken: true,
        relayConnected: false,
        relayErrorCode: 'incompatible_version',
        hostEnabled: true,
        hostPlatform: 'win32',
        authorizedClients: [],
        addedHosts: [],
        activeHost: {
          hostKey: 'local',
          kind: 'local',
          hostPlatform: 'win32',
          connectionState: 'connected',
        },
      }).success,
    ).toBe(true)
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
      'universal-skills.read.request',
      'universal-skills.save.request',
      'universal-skills.delete.request',
      'universal-skills.set-enabled.request',
      'universal-skills.approve.request',
      'universal-skills.import.scan.request',
      'universal-skills.import.execute.request',
      'universal-skills.import.preview.request',
      'universal-skills.import.apply.request',
    ]
    for (const method of blocked) {
      expect(REMOTE_ALLOWED_RPC_METHODS.has(method)).toBe(false)
      expect(auditRemoteRpcRequest(method, {}, connOwnerKey).ok).toBe(false)
    }

    const allowedSidebarParity = [
      'workspace.deactivate.request',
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
      'universal-skills.list.request',
      'universal-skill-preview.read.request',
      'universal-skill-proposal.read.request',
      'universal-skill-proposal.resolve.request',
    ]
    for (const method of allowedSidebarParity) {
      expect(REMOTE_ALLOWED_RPC_METHODS.has(method)).toBe(true)
    }

    expect(
      auditRemoteRpcRequest(
        'universal-skill-proposal.read.request',
        { input: { sessionId, proposalId: '44444444-4444-4444-8444-444444444444' } },
        connOwnerKey,
      ),
    ).toEqual({
      ok: true,
      payload: {
        input: { sessionId, proposalId: '44444444-4444-4444-8444-444444444444' },
      },
    })
    expect(
      auditRemoteRpcRequest(
        'universal-skill-proposal.resolve.request',
        {
          input: {
            sessionId,
            proposalId: '44444444-4444-4444-8444-444444444444',
            decision: 'confirm',
          },
        },
        connOwnerKey,
      ),
    ).toEqual({
      ok: true,
      payload: {
        input: {
          sessionId,
          proposalId: '44444444-4444-4444-8444-444444444444',
          decision: 'confirm',
        },
      },
    })

    expect(
      auditRemoteRpcRequest(
        'workspace.deactivate.request',
        { ownerKey: spoofedOwnerKey, ownerId: spoofedOwnerKey, input: { injected: true } },
        connOwnerKey,
      ),
    ).toEqual({ ok: true, payload: {} })

    expect(targetHostKeySchema.safeParse('local').success).toBe(true)
    expect(targetHostKeySchema.safeParse('remote:0123456789abcdef0123456789abcdef').success).toBe(
      true,
    )
    expect(targetHostKeySchema.safeParse('remote:UPPERCASE').success).toBe(false)
    expect(targetHostKeySchema.safeParse('other').success).toBe(false)
  })

  it('blocks absolute, traversal, URL-encoded, query, and sensitive paths across diff/undo/comment RPCs and validates same-Project preview paths safely', () => {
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

    // Remote read-only preview paths STILL reject UNC, home, traversal, encoded separators/dots,
    // non-local file://, query/fragment, Windows device names, and sensitive files in BOTH relative and absolute forms.
    const forbiddenPreviewPaths = [
      '\\\\server\\share\\secret.txt',
      'file://server/share/secret.txt',
      '~/.ssh/id_ed25519',
      '../outside.txt',
      'src/../../outside.txt',
      '/repo/../etc/passwd',
      'file:///repo/%2e%2e/etc/passwd',
      'file:///repo/sub%2fsecret.txt',
      'file:///repo/sub%5csecret.txt',
      'file:///repo/a%00.png',
      'C:\\repo\\CON.txt',
      'C:\\repo\\NUL',
      '/repo/.env',
      '/repo/.env.local',
      'file:///C:/repo/apps/desktop/.env.production',
      '/repo/.git/config',
      'file:///repo/.git/hooks/pre-commit',
      'C:\\repo\\certs\\server.pem',
      '/repo/keys/id_ed25519',
      '/repo/config/auth.json',
      'C:\\repo\\.npmrc',
      '.ssh%2fdiagram.png',
      'keys%2fid_ed25519?.png',
      'docs/a.png#frag',
      'sandbox:/tmp/a.png',
      'https://example.com/a.png',
    ]
    for (const badPreviewPath of forbiddenPreviewPaths) {
      expect(validateRemoteProjectPreviewPath(badPreviewPath).ok).toBe(false)
      for (const method of ['project-file.read.request', 'project-image.read.request']) {
        expect(
          auditRemoteRpcRequest(
            method,
            { input: { sessionId, path: badPreviewPath } },
            connOwnerKey,
          ).ok,
        ).toBe(false)
      }
    }

    // Structurally safe local absolute & file:/// paths pass contract audit so Host Utility
    // matches them lexically against same-Project allowlisted roots (never probing external disk paths).
    for (const candidate of [
      '/Users/dev/project/docs/mockup.html',
      'C:\\git-repos\\Pact-public\\docs\\shot.png',
      'file:///C:/git-repos/Pact-public/docs/shot.png',
    ]) {
      expect(validateRemoteProjectPreviewPath(candidate)).toEqual({
        ok: true,
        normalized: candidate,
      })
      const auditedFile = auditRemoteRpcRequest(
        'project-file.read.request',
        { input: { sessionId, path: candidate, workspaceOnly: false } },
        connOwnerKey,
      )
      expect(auditedFile).toEqual({
        ok: true,
        payload: {
          input: {
            sessionId,
            path: candidate,
            workspaceOnly: true,
          },
        },
      })
      const auditedImage = auditRemoteRpcRequest(
        'project-image.read.request',
        { input: { sessionId, path: candidate } },
        connOwnerKey,
      )
      expect(auditedImage).toEqual({
        ok: true,
        payload: {
          input: {
            sessionId,
            path: candidate,
          },
        },
      })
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

  it('hard-blocks sensitive paths via isRemoteSensitivePath and validates project-image.chunk.request contracts', () => {
    for (const sensitive of [
      '.env',
      '/repo/.env.production',
      'C:\\Users\\dev\\.ssh\\id_ed25519',
      '/Users/dev/.gnupg/private-keys-v1.d/key',
      '/Users/dev/.kube/config',
      '/Users/dev/.docker/config.json',
      '/etc/shadow',
      '/etc/sudoers',
      '/tmp/server.pem',
      'C:\\certs\\private.key',
      '/repo/.git/config',
      '/repo/.npmrc',
      '/repo/auth.json',
    ]) {
      expect(isRemoteSensitivePath(sensitive)).toBe(true)
    }
    for (const safe of [
      '/tmp/report-chart.png',
      'C:\\Users\\dev\\Desktop\\screenshot.png',
      'docs/architecture.md',
    ]) {
      expect(isRemoteSensitivePath(safe)).toBe(false)
    }

    expect(REMOTE_ALLOWED_RPC_METHODS.has('project-image.chunk.request')).toBe(true)
    const streamId = '44444444-4444-4444-8444-444444444444'
    expect(
      auditRemoteRpcRequest(
        'project-image.chunk.request',
        { input: { streamId, offset: 0, length: REMOTE_PROJECT_IMAGE_CHUNK_BYTES } },
        connOwnerKey,
      ).ok,
    ).toBe(true)
    expect(
      remoteProjectImageChunkInputSchema.safeParse({
        streamId,
        offset: 0,
        length: REMOTE_PROJECT_IMAGE_CHUNK_BYTES + 1,
      }).success,
    ).toBe(false)
    expect(
      remoteProjectImageChunkResultSchema.safeParse({
        streamId,
        offset: 0,
        totalBytes: 1024,
        dataBase64: 'AAAA',
        eof: true,
      }).success,
    ).toBe(true)
  })

  it('allows the 7 Code Lens & Code Trail RPCs and strictly audits every relative path field', () => {
    const allowedMethods = [
      'project-directory.list.request',
      'code-trail.read.request',
      'code-review-decisions.list.request',
      'code-review-decisions.set.request',
      'code-review-decisions.clear.request',
      'workspace-hunk.reject.request',
      'workspace-symbol.definitions.request',
    ] as const
    for (const method of allowedMethods) {
      expect(REMOTE_ALLOWED_RPC_METHODS.has(method)).toBe(true)
    }

    const crSessionId = '55555555-5555-4555-8555-555555555555'
    // Root directory listing permits undefined or exact '', rejecting './' or traversal/sensitive paths.
    expect(
      auditRemoteRpcRequest(
        'project-directory.list.request',
        { input: { sessionId: crSessionId } },
        connOwnerKey,
      ).ok,
    ).toBe(true)
    expect(
      auditRemoteRpcRequest(
        'project-directory.list.request',
        { input: { sessionId: crSessionId, relativePath: '' } },
        connOwnerKey,
      ).ok,
    ).toBe(true)
    for (const badPath of ['./', '.', '../secret', '/etc', '.env', '.git/config', 'keys/id_rsa']) {
      expect(
        auditRemoteRpcRequest(
          'project-directory.list.request',
          { input: { sessionId: crSessionId, relativePath: badPath } },
          connOwnerKey,
        ),
      ).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    }

    // Required path fields reject missing/empty/traversal/sensitive values and normalize valid relative paths.
    expect(
      auditRemoteRpcRequest(
        'workspace-hunk.reject.request',
        { input: { sessionId: crSessionId, path: './src/app.ts' } },
        connOwnerKey,
      ),
    ).toMatchObject({
      ok: true,
      payload: { input: { sessionId: crSessionId, path: 'src/app.ts' } },
    })
    for (const badPath of [
      '',
      '../outside.ts',
      'C:\\repo\\a.ts',
      '.env.production',
      'certs/a.pem',
    ]) {
      expect(
        auditRemoteRpcRequest(
          'workspace-hunk.reject.request',
          { input: { sessionId: crSessionId, path: badPath } },
          connOwnerKey,
        ),
      ).toMatchObject({ ok: false, code: 'FORBIDDEN' })
      expect(
        auditRemoteRpcRequest(
          'code-review-decisions.set.request',
          { input: { sessionId: crSessionId, filePath: badPath } },
          connOwnerKey,
        ),
      ).toMatchObject({ ok: false, code: 'FORBIDDEN' })
      expect(
        auditRemoteRpcRequest(
          'workspace-symbol.definitions.request',
          { input: { sessionId: crSessionId, fromPath: badPath } },
          connOwnerKey,
        ),
      ).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    }
    expect(
      auditRemoteRpcRequest(
        'code-review-decisions.set.request',
        { input: { sessionId: crSessionId } },
        connOwnerKey,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    expect(
      auditRemoteRpcRequest(
        'workspace-symbol.definitions.request',
        { input: { sessionId: crSessionId } },
        connOwnerKey,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' })

    // Optional filePath on clear and lookupPath on diff reads reject empty/sensitive/traversal values.
    expect(
      auditRemoteRpcRequest(
        'code-review-decisions.clear.request',
        { input: { sessionId: crSessionId } },
        connOwnerKey,
      ).ok,
    ).toBe(true)
    expect(
      auditRemoteRpcRequest(
        'code-review-decisions.clear.request',
        { input: { sessionId: crSessionId, filePath: 'auth.json' } },
        connOwnerKey,
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' })
    for (const diffMethod of ['working-tree-diff.read.request', 'session-diff.read.request']) {
      expect(
        auditRemoteRpcRequest(diffMethod, { input: { sessionId: crSessionId } }, connOwnerKey).ok,
      ).toBe(true)
      expect(
        auditRemoteRpcRequest(
          diffMethod,
          { input: { sessionId: crSessionId, lookupPath: './src/service.ts' } },
          connOwnerKey,
        ),
      ).toMatchObject({
        ok: true,
        payload: { input: { sessionId: crSessionId, lookupPath: 'src/service.ts' } },
      })
      for (const badLookup of ['', '../secret.ts', '.env', 'tls/private.key']) {
        expect(
          auditRemoteRpcRequest(
            diffMethod,
            { input: { sessionId: crSessionId, lookupPath: badLookup } },
            connOwnerKey,
          ),
        ).toMatchObject({ ok: false, code: 'FORBIDDEN' })
      }
    }
  })
})

describe('web remote client platform, environment, auth & media lease contracts', () => {
  const sampleId = 'a'.repeat(32)
  const pub32 = 'A'.repeat(43)
  const share44 = 'B'.repeat(44)
  const sig64 = 'C'.repeat(86)
  const sessionId = '33333333-3333-4333-8333-333333333333'

  it('splits host platforms from client platforms so browsers can pair as clients but never as hosts', () => {
    expect(remoteHostPlatformSchema.safeParse('web').success).toBe(false)
    expect(remoteClientPlatformSchema.safeParse('web').success).toBe(true)

    expect(
      remoteAuthorizedClientSchema.safeParse({
        deviceId: sampleId,
        name: 'Pact Web · Chrome',
        platform: 'web',
        ed25519PublicKey: pub32,
        x25519PublicKey: pub32,
        pairedAt: '2026-12-26T00:00:00.000Z',
      }).success,
    ).toBe(true)

    expect(
      remotePairHandshakeMessageSchema.safeParse({
        kind: 'pair.client_hello',
        version: REMOTE_PROTOCOL_VERSION,
        clientDeviceId: sampleId,
        clientName: 'Pact Web',
        clientPlatform: 'web',
        clientEd25519PublicKey: pub32,
        clientX25519PublicKey: pub32,
        clientSpake2Share: share44,
        clientNonce: pub32,
      }).success,
    ).toBe(true)

    expect(
      remotePairHandshakeMessageSchema.safeParse({
        kind: 'pair.host_hello',
        version: REMOTE_PROTOCOL_VERSION,
        hostDeviceId: sampleId,
        hostName: 'Web Fake Host',
        hostPlatform: 'web',
        hostEd25519PublicKey: pub32,
        hostX25519PublicKey: pub32,
        hostSpake2Share: share44,
        hostNonce: pub32,
        hostSignature: sig64,
        hostConfirm: pub32,
      }).success,
    ).toBe(false)
  })

  it('validates browser relay auth frame, client environment, and workspace targets', () => {
    expect(RELAY_BROWSER_AUTH_SUBPROTOCOL).toBe('pact-relay.v2.auth')
    expect(
      remoteRelayClientAuthMessageSchema.safeParse({
        type: 'relay.auth',
        version: REMOTE_RELAY_WIRE_VERSION,
        token: 'a'.repeat(64),
      }).success,
    ).toBe(true)
    expect(
      remoteRelayClientAuthMessageSchema.safeParse({
        type: 'relay.auth',
        version: REMOTE_RELAY_WIRE_VERSION,
        token: '',
      }).success,
    ).toBe(true)
    expect(
      remoteRelayClientAuthMessageSchema.safeParse({
        type: 'relay.auth',
        version: REMOTE_RELAY_WIRE_VERSION,
        token: ' secret ',
      }).success,
    ).toBe(false)
    expect(
      remoteRelayClientAuthMessageSchema.safeParse({
        type: 'relay.auth',
        version: REMOTE_RELAY_WIRE_VERSION,
        token: 'a\nb',
      }).success,
    ).toBe(false)
    expect(
      remoteRelayClientAuthMessageSchema.safeParse({
        type: 'relay.auth',
        version: REMOTE_RELAY_WIRE_VERSION,
        token: 'a'.repeat(257),
      }).success,
    ).toBe(false)

    expect(
      clientEnvironmentSchema.safeParse({ kind: 'desktop', hasLocalWorkspace: true }).success,
    ).toBe(true)
    expect(
      clientEnvironmentSchema.safeParse({
        kind: 'web',
        hasLocalWorkspace: false,
        isStandalonePwa: true,
      }).success,
    ).toBe(true)
    expect(
      clientEnvironmentSchema.safeParse({ kind: 'web', hasLocalWorkspace: true }).success,
    ).toBe(false)

    expect(workspaceTargetSchema.safeParse({ kind: 'none' }).success).toBe(true)
    expect(workspaceTargetSchema.safeParse({ kind: 'local', hostKey: 'local' }).success).toBe(true)
    expect(
      workspaceTargetSchema.safeParse({
        kind: 'remote',
        hostId: sampleId,
        hostKey: `remote:${sampleId}`,
      }).success,
    ).toBe(true)
    expect(
      workspaceTargetSchema.safeParse({
        kind: 'remote',
        hostId: sampleId,
        hostKey: `remote:${'b'.repeat(32)}`,
      }).success,
    ).toBe(false)
  })

  it('permits controlled blob URLs + mediaLease only on Renderer projectImageSchema and blocks them on remote wire', () => {
    const blobUrl = 'blob:https://pact.example.com/11111111-2222-4333-8444-555555555555'
    const blobOnlyImage = {
      sessionId,
      relativePath: 'assets/shot.png',
      mimeType: 'image/png' as const,
      byteLength: 4 * 1024 * 1024,
      mediaUrl: blobUrl,
    }
    const leasedImage = {
      ...blobOnlyImage,
      mediaLease: {
        kind: 'leased' as const,
        resourceId: 'lease-1',
        residentBytes: 4 * 1024 * 1024,
        connectionBound: true,
      },
    }

    expect(projectImageSchema.safeParse(leasedImage).success).toBe(true)
    expect(
      projectImageSchema.safeParse({
        ...blobOnlyImage,
        mediaUrl: 'blob:http://localhost:5173/11111111-2222-4333-8444-555555555555',
      }).success,
    ).toBe(true)
    expect(
      projectImageSchema.safeParse({
        ...blobOnlyImage,
        mediaUrl: 'blob:http://[::1]:5173/11111111-2222-4333-8444-555555555555',
      }).success,
    ).toBe(true)
    expect(remoteProjectImageWireSchema.safeParse(blobOnlyImage).success).toBe(false)
    expect(utilityProjectImageSchema.safeParse(blobOnlyImage).success).toBe(false)
    expect(remoteProjectImageWireSchema.safeParse(leasedImage).success).toBe(false)

    for (const badUrl of [
      'https://evil.example.com/x.png',
      'file:///etc/passwd',
      'blob:https://user:pass@evil.com/12345678',
      'blob:https://evil.com?q=1/12345678',
      'blob:https://evil.com#x/12345678',
      'blob:https://"onerror="x/12345678',
      'blob:http://evil.com/12345678',
      `blob:https://${'a'.repeat(320)}.com/12345678`,
    ]) {
      expect(projectImageSchema.safeParse({ ...blobOnlyImage, mediaUrl: badUrl }).success).toBe(
        false,
      )
    }

    expect(isConnectionBoundProjectImage(leasedImage)).toBe(true)
    expect(getProjectImageResidentBytes(leasedImage)).toBe(4 * 1024 * 1024)
    expect(
      isConnectionBoundProjectImage({
        mediaUrl: 'pact-media://image/11111111-2222-4333-8444-555555555555',
      }),
    ).toBe(true)
    expect(isConnectionBoundProjectImage({})).toBe(false)
  })
})
