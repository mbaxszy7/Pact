import { remoteCodeIntelligenceRpcSchema, type RpcResult } from '@pact/contracts'

import type { UtilityProcessClient } from '../../utility-process/client'

export function remoteCodeOwner(key: string, epoch: number) {
  return { ownerKey: 'remote:' + key, connectionId: key + ':' + epoch, remoteRestricted: true }
}
export async function dispatchRemoteCodeIntelligenceRpc(
  client: UtilityProcessClient,
  method: string,
  input: unknown,
  owner: ReturnType<typeof remoteCodeOwner>,
): Promise<RpcResult<unknown>> {
  const parsed = remoteCodeIntelligenceRpcSchema.safeParse({ method, input })
  if (!parsed.success)
    return {
      ok: false,
      error: { code: 'VALIDATION', message: 'Invalid code intelligence request.' },
    }
  const req = parsed.data
  const unavailable = {
    ok: false,
    error: { code: 'RUNTIME_UNAVAILABLE', message: 'Code intelligence unavailable.' },
  } as const
  switch (req.method) {
    case 'code-intelligence.attach':
      return client.attachCodeIntelligence?.(req.input, owner) ?? unavailable
    case 'code-intelligence.release':
      return client.releaseCodeIntelligence?.(req.input, owner) ?? unavailable
    case 'code-intelligence.status':
      return client.getCodeIntelligenceStatus?.(req.input, owner) ?? unavailable
    case 'code-intelligence.reprobe':
      return client.reprobeCodeIntelligenceServer?.(req.input, owner) ?? unavailable
    case 'code-intelligence.sync-documents':
      return client.syncCodeIntelligenceDocuments?.(req.input, owner) ?? unavailable
    case 'code-intelligence.query-locations':
      return client.queryCodeLocations?.(req.input, owner) ?? unavailable
    case 'code-intelligence.read-hover':
      return client.readCodeHover?.(req.input, owner) ?? unavailable
    case 'code-intelligence.read-symbols':
      return client.readCodeSymbols?.(req.input, owner) ?? unavailable
    case 'code-intelligence.search-text':
      return client.searchWorkspaceText?.(req.input, owner) ?? unavailable
    case 'code-intelligence.read-target':
      return client.readCodeTarget?.(req.input, owner) ?? unavailable
    case 'code-intelligence.cancel':
      return client.cancelCodeIntelligenceRequest?.(req.input, owner) ?? unavailable
    default:
      return unavailable
  }
}
