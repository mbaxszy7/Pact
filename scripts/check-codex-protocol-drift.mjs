import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import { isScriptEntry } from './script-entry.mjs'

/**
 * Dev-only Codex app-server protocol drift checker (inspired by codex-plugin-cc).
 * Generates current TypeScript protocol bindings from the installed `codex` CLI
 * into a temporary directory and verifies every v2 RPC method, notification,
 * server request, and InitializeCapabilities key used by Pact still matches.
 */

export const PACT_CODEX_V2_CLIENT_REQUESTS = Object.freeze([
  'initialize',
  'account/read',
  'account/rateLimits/read',
  'config/read',
  'model/list',
  'skills/list',
  'thread/start',
  'thread/resume',
  'thread/read',
  'thread/fork',
  'thread/name/set',
  'turn/start',
  'turn/steer',
  'turn/interrupt',
  'command/exec/terminate',
])

export const PACT_CODEX_V2_SERVER_NOTIFICATIONS = Object.freeze([
  'account/updated',
  'error',
  'thread/started',
  'thread/status/changed',
  'thread/name/updated',
  'thread/tokenUsage/updated',
  'skills/changed',
  'turn/started',
  'turn/completed',
  'turn/diff/updated',
  'turn/plan/updated',
  'item/started',
  'item/completed',
  'item/agentMessage/delta',
  'item/plan/delta',
  'item/reasoning/summaryTextDelta',
  'item/reasoning/textDelta',
  'item/commandExecution/outputDelta',
  'item/fileChange/outputDelta',
  'command/exec/outputDelta',
  'process/outputDelta',
  'rawResponseItem/completed',
  'rawResponse/completed',
  'serverRequest/resolved',
])

export const PACT_CODEX_V2_SERVER_REQUESTS = Object.freeze([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
])

export const PACT_CODEX_INITIALIZE_CAPABILITY_KEYS = Object.freeze([
  'experimentalApi',
  'optOutNotificationMethods',
])

export function extractUnionMethodNames(sourceText) {
  const methods = new Set()
  for (const match of sourceText.matchAll(/"method":\s*"([^"]+)"/gu)) {
    methods.add(match[1])
  }
  return methods
}

export function extractObjectFieldNames(sourceText) {
  const fields = new Set()
  for (const match of sourceText.matchAll(/^\s*([A-Za-z0-9_]+)\??\s*:/gmu)) {
    fields.add(match[1])
  }
  return fields
}

export function extractOptOutMethodsFromProbeSource(sourceText) {
  const block =
    /CODEX_NON_STREAMING_OPT_OUT_NOTIFICATIONS\s*=\s*Object\.freeze\(\[([\s\S]*?)\]/u.exec(
      sourceText,
    )
  if (!block) return []
  return [...block[1].matchAll(/'([^']+)'/gu)].map((match) => match[1])
}

export function compareCodexProtocolBindings(schema, optOutMethods = []) {
  const problems = []
  for (const method of PACT_CODEX_V2_CLIENT_REQUESTS) {
    if (!schema.clientRequests.has(method)) {
      problems.push(`Missing ClientRequest method in generated Codex schema: ${method}`)
    }
  }
  for (const method of PACT_CODEX_V2_SERVER_NOTIFICATIONS) {
    if (!schema.serverNotifications.has(method)) {
      problems.push(`Missing ServerNotification method in generated Codex schema: ${method}`)
    }
  }
  for (const method of optOutMethods) {
    if (!schema.serverNotifications.has(method)) {
      problems.push(`Unknown optOutNotificationMethods entry in native-info-probe.ts: ${method}`)
    }
  }
  for (const method of PACT_CODEX_V2_SERVER_REQUESTS) {
    if (!schema.serverRequests.has(method)) {
      problems.push(`Missing ServerRequest method in generated Codex schema: ${method}`)
    }
  }
  for (const key of PACT_CODEX_INITIALIZE_CAPABILITY_KEYS) {
    if (!schema.initializeCapabilities.has(key)) {
      problems.push(`Missing InitializeCapabilities field in generated Codex schema: ${key}`)
    }
  }
  return problems
}

export function runCodexProtocolDriftCheck(options = {}) {
  const codexBin = options.codexBin ?? process.env.PACT_CODEX_BIN ?? 'codex'
  const rootDir = options.rootDir ?? resolve(import.meta.dirname, '..')
  const probeSource = readFileSync(
    resolve(rootDir, 'apps/desktop/src/utility/native-info-probe.ts'),
    'utf8',
  )
  const optOutMethods = extractOptOutMethodsFromProbeSource(probeSource)
  if (optOutMethods.length === 0) {
    return {
      ok: false,
      version: undefined,
      problems: [
        'Could not locate CODEX_NON_STREAMING_OPT_OUT_NOTIFICATIONS in native-info-probe.ts',
      ],
    }
  }

  const versionResult = spawnSync(codexBin, ['--version'], {
    shell: false,
    encoding: 'utf8',
  })
  if (versionResult.error || versionResult.status !== 0) {
    return {
      ok: false,
      version: undefined,
      problems: [
        `Unable to execute '${codexBin} --version': ${versionResult.error?.message ?? versionResult.stderr?.trim() ?? `exit ${versionResult.status}`}`,
      ],
    }
  }
  const version = versionResult.stdout.trim()

  const tmpDir = mkdtempSync(join(tmpdir(), 'pact-codex-protocol-'))
  try {
    const genResult = spawnSync(
      codexBin,
      ['app-server', 'generate-ts', '--experimental', '--out', tmpDir],
      {
        shell: false,
        encoding: 'utf8',
      },
    )
    if (genResult.error || genResult.status !== 0) {
      return {
        ok: false,
        version,
        problems: [
          `Failed to run '${codexBin} app-server generate-ts': ${genResult.error?.message ?? genResult.stderr?.trim() ?? `exit ${genResult.status}`}`,
        ],
      }
    }
    const schema = {
      clientRequests: extractUnionMethodNames(
        readFileSync(join(tmpDir, 'ClientRequest.ts'), 'utf8'),
      ),
      serverNotifications: extractUnionMethodNames(
        readFileSync(join(tmpDir, 'ServerNotification.ts'), 'utf8'),
      ),
      serverRequests: extractUnionMethodNames(
        readFileSync(join(tmpDir, 'ServerRequest.ts'), 'utf8'),
      ),
      initializeCapabilities: extractObjectFieldNames(
        readFileSync(join(tmpDir, 'InitializeCapabilities.ts'), 'utf8'),
      ),
    }
    const problems = compareCodexProtocolBindings(schema, optOutMethods)
    return {
      ok: problems.length === 0,
      version,
      counts: {
        clientRequests: schema.clientRequests.size,
        serverNotifications: schema.serverNotifications.size,
        serverRequests: schema.serverRequests.size,
        optOutMethods: optOutMethods.length,
      },
      problems,
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

if (isScriptEntry(import.meta.url)) {
  const result = runCodexProtocolDriftCheck()
  if (!result.ok) {
    console.error(
      `Codex protocol drift check failed${result.version ? ` (${result.version})` : ''}:\n${result.problems.map((p) => `- ${p}`).join('\n')}`,
    )
    process.exitCode = 1
  } else {
    console.log(
      `Codex protocol drift check passed (${result.version}): verified ${PACT_CODEX_V2_CLIENT_REQUESTS.length} client requests, ${PACT_CODEX_V2_SERVER_NOTIFICATIONS.length} server notifications, ${PACT_CODEX_V2_SERVER_REQUESTS.length} server requests, and ${result.counts.optOutMethods} opt-out methods against ${result.counts.clientRequests}/${result.counts.serverNotifications}/${result.counts.serverRequests} generated definitions.`,
    )
  }
}
