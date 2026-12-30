import { z } from 'zod'

import * as code from './code-intelligence.js'
import { rpcResultSchema, type RpcResult } from './ipc-and-health.js'

const envelope = {
  requestId: z.string().uuid(),
  ownerKey: z.string().min(1).max(128),
  connectionId: z.string().min(1).max(128),
  remoteRestricted: z.boolean().optional(),
}
export const codeIntelligenceRequests = [
  z.strictObject({ ...envelope, type: z.literal('code-intelligence.release-owner.request') }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.attach.request'),
    input: code.attachCodeIntelligenceInputSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.release.request'),
    input: code.releaseCodeIntelligenceInputSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.status.request'),
    input: code.getCodeIntelligenceStatusInputSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.reprobe.request'),
    input: code.reprobeCodeIntelligenceServerInputSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.configure.request'),
    input: code.configureCodeIntelligenceServerInputSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.sync.request'),
    input: code.syncCodeIntelligenceDocumentsInputSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.locations.request'),
    input: code.queryCodeLocationsInputSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.hover.request'),
    input: code.readCodeHoverInputSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.symbols.request'),
    input: code.readCodeSymbolsInputSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.search.request'),
    input: code.searchWorkspaceTextInputSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.target.request'),
    input: code.readCodeTargetInputSchema,
  }),
  z.strictObject({
    ...envelope,
    type: z.literal('code-intelligence.cancel.request'),
    input: code.cancelCodeIntelligenceRequestInputSchema,
  }),
] as const
export const codeIntelligenceResponses = [
  z.strictObject({
    requestId: envelope.requestId,
    type: z.literal('code-intelligence.release-owner.response'),
    result: rpcResultSchema(code.releaseCodeIntelligenceResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.attach.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.attachCodeIntelligenceResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.release.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.releaseCodeIntelligenceResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.status.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.getCodeIntelligenceStatusResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.reprobe.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.reprobeCodeIntelligenceServerResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.configure.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.configureCodeIntelligenceServerResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.sync.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.syncCodeIntelligenceDocumentsResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.locations.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.queryCodeLocationsResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.hover.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.readCodeHoverResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.symbols.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.readCodeSymbolsResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.search.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.searchWorkspaceTextResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.target.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.readCodeTargetResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-intelligence.cancel.response'),
    requestId: envelope.requestId,
    result: rpcResultSchema(code.cancelCodeIntelligenceRequestResultSchema),
  }),
] as const

export type CodeIntelligenceOwner = {
  readonly ownerKey: string
  readonly connectionId: string
  readonly remoteRestricted?: boolean | undefined
}
export interface CodeIntelligenceBridge {
  attachCodeIntelligence(
    input: code.AttachCodeIntelligenceInput,
  ): Promise<RpcResult<code.AttachCodeIntelligenceResult>>
  releaseCodeIntelligence(
    input: code.ReleaseCodeIntelligenceInput,
  ): Promise<RpcResult<code.ReleaseCodeIntelligenceResult>>
  getCodeIntelligenceStatus(
    input: code.GetCodeIntelligenceStatusInput,
  ): Promise<RpcResult<code.GetCodeIntelligenceStatusResult>>
  reprobeCodeIntelligenceServer(
    input: code.ReprobeCodeIntelligenceServerInput,
  ): Promise<RpcResult<code.ReprobeCodeIntelligenceServerResult>>
  configureCodeIntelligenceServer(
    input: code.ConfigureCodeIntelligenceServerInput,
  ): Promise<RpcResult<code.ConfigureCodeIntelligenceServerResult>>
  selectCodeIntelligenceExecutable(
    input: code.SelectCodeIntelligenceExecutableInput,
  ): Promise<RpcResult<code.SelectCodeIntelligenceExecutableResult>>
  syncCodeIntelligenceDocuments(
    input: code.SyncCodeIntelligenceDocumentsInput,
  ): Promise<RpcResult<code.SyncCodeIntelligenceDocumentsResult>>
  queryCodeLocations(
    input: code.QueryCodeLocationsInput,
  ): Promise<RpcResult<code.QueryCodeLocationsResult>>
  readCodeHover(input: code.ReadCodeHoverInput): Promise<RpcResult<code.ReadCodeHoverResult>>
  readCodeSymbols(input: code.ReadCodeSymbolsInput): Promise<RpcResult<code.ReadCodeSymbolsResult>>
  searchWorkspaceText(
    input: code.SearchWorkspaceTextInput,
  ): Promise<RpcResult<code.SearchWorkspaceTextResult>>
  readCodeTarget(input: code.ReadCodeTargetInput): Promise<RpcResult<code.ReadCodeTargetResult>>
  cancelCodeIntelligenceRequest(
    input: code.CancelCodeIntelligenceRequestInput,
  ): Promise<RpcResult<code.CancelCodeIntelligenceRequestResult>>
  onCodeIntelligenceChanged(subscriber: (event: code.CodeIntelligenceChanged) => void): () => void
}
