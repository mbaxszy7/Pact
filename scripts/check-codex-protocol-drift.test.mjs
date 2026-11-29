import assert from 'node:assert/strict'
import test from 'node:test'

import {
  compareCodexProtocolBindings,
  extractObjectFieldNames,
  extractOptOutMethodsFromProbeSource,
  extractUnionMethodNames,
  PACT_CODEX_INITIALIZE_CAPABILITY_KEYS,
  PACT_CODEX_V2_CLIENT_REQUESTS,
  PACT_CODEX_V2_SERVER_NOTIFICATIONS,
  PACT_CODEX_V2_SERVER_REQUESTS,
} from './check-codex-protocol-drift.mjs'

void test('extractUnionMethodNames and extractObjectFieldNames parse generated bindings', () => {
  const unionSrc =
    'export type ClientRequest = { "method": "initialize", "params": InitializeParams } | { "method": "turn/start", "params": TurnStartParams };'
  assert.deepEqual([...extractUnionMethodNames(unionSrc)], ['initialize', 'turn/start'])

  const capSrc = `export type InitializeCapabilities = {\n  experimentalApi: boolean,\n  optOutNotificationMethods?: Array<string> | null,\n};`
  assert.deepEqual(
    [...extractObjectFieldNames(capSrc)],
    ['experimentalApi', 'optOutNotificationMethods'],
  )
})

void test('extractOptOutMethodsFromProbeSource reads frozen list entries', () => {
  const sample = `export const CODEX_NON_STREAMING_OPT_OUT_NOTIFICATIONS = Object.freeze([\n  'item/agentMessage/delta',\n  'turn/diff/updated',\n] as const)`
  assert.deepEqual(extractOptOutMethodsFromProbeSource(sample), [
    'item/agentMessage/delta',
    'turn/diff/updated',
  ])
})

void test('compareCodexProtocolBindings passes on complete schema and flags drifted methods', () => {
  const fullSchema = {
    clientRequests: new Set(PACT_CODEX_V2_CLIENT_REQUESTS),
    serverNotifications: new Set(PACT_CODEX_V2_SERVER_NOTIFICATIONS),
    serverRequests: new Set(PACT_CODEX_V2_SERVER_REQUESTS),
    initializeCapabilities: new Set(PACT_CODEX_INITIALIZE_CAPABILITY_KEYS),
  }
  assert.deepEqual(
    compareCodexProtocolBindings(fullSchema, ['item/agentMessage/delta', 'turn/diff/updated']),
    [],
  )

  const driftedSchema = {
    clientRequests: new Set(
      PACT_CODEX_V2_CLIENT_REQUESTS.filter((method) => method !== 'turn/steer'),
    ),
    serverNotifications: new Set(PACT_CODEX_V2_SERVER_NOTIFICATIONS),
    serverRequests: new Set(PACT_CODEX_V2_SERVER_REQUESTS),
    initializeCapabilities: new Set(['experimentalApi']),
  }
  const problems = compareCodexProtocolBindings(driftedSchema, ['item/doesNotExist/delta'])
  assert.equal(problems.length, 3)
  assert.ok(problems.some((line) => line.includes('turn/steer')))
  assert.ok(problems.some((line) => line.includes('item/doesNotExist/delta')))
  assert.ok(problems.some((line) => line.includes('optOutNotificationMethods')))
})
