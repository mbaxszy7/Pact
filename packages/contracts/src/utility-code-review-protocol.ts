import { z } from 'zod'

import {
  codeReviewDecisionsClearInputSchema,
  codeReviewDecisionsClearResultSchema,
  codeReviewDecisionsListInputSchema,
  codeReviewDecisionsListResultSchema,
  codeReviewDecisionSetInputSchema,
  codeReviewDecisionSetResultSchema,
  projectDirectoryListInputSchema,
  projectDirectoryListResultSchema,
  workspaceHunkRejectInputSchema,
  workspaceHunkRejectResultSchema,
  workspaceSymbolDefinitionsInputSchema,
  workspaceSymbolDefinitionsResultSchema,
  type CodeReviewDecisionsClearInput,
  type CodeReviewDecisionsClearResult,
  type CodeReviewDecisionsListInput,
  type CodeReviewDecisionsListResult,
  type CodeReviewDecisionSetInput,
  type CodeReviewDecisionSetResult,
  type ProjectDirectoryListInput,
  type ProjectDirectoryListResult,
  type WorkspaceHunkRejectInput,
  type WorkspaceHunkRejectResult,
  type WorkspaceSymbolDefinitionsInput,
  type WorkspaceSymbolDefinitionsResult,
} from './code-review-workbench.js'
import {
  readCodeTrailInputSchema,
  readCodeTrailResultSchema,
  type ReadCodeTrailInput,
  type ReadCodeTrailResult,
} from './code-trail.js'
import { rpcResultSchema, type RpcResult } from './ipc-and-health.js'

export const codeReviewRequests = [
  z.strictObject({
    type: z.literal('project-directory.list.request'),
    requestId: z.string().uuid(),
    input: projectDirectoryListInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('code-trail.read.request'),
    requestId: z.string().uuid(),
    input: readCodeTrailInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('code-review-decisions.list.request'),
    requestId: z.string().uuid(),
    input: codeReviewDecisionsListInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('code-review-decisions.set.request'),
    requestId: z.string().uuid(),
    input: codeReviewDecisionSetInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('code-review-decisions.clear.request'),
    requestId: z.string().uuid(),
    input: codeReviewDecisionsClearInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('workspace-hunk.reject.request'),
    requestId: z.string().uuid(),
    input: workspaceHunkRejectInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal('workspace-symbol.definitions.request'),
    callerKey: z.string().min(1).max(128).optional(),
    requestId: z.string().uuid(),
    input: workspaceSymbolDefinitionsInputSchema,
    remoteRestricted: z.boolean().optional(),
  }),
] as const

export const codeReviewResponses = [
  z.strictObject({
    type: z.literal('project-directory.list.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(projectDirectoryListResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-trail.read.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(readCodeTrailResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-review-decisions.list.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(codeReviewDecisionsListResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-review-decisions.set.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(codeReviewDecisionSetResultSchema),
  }),
  z.strictObject({
    type: z.literal('code-review-decisions.clear.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(codeReviewDecisionsClearResultSchema),
  }),
  z.strictObject({
    type: z.literal('workspace-hunk.reject.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workspaceHunkRejectResultSchema),
  }),
  z.strictObject({
    type: z.literal('workspace-symbol.definitions.response'),
    requestId: z.string().uuid(),
    result: rpcResultSchema(workspaceSymbolDefinitionsResultSchema),
  }),
] as const

export interface CodeReviewBridge {
  listProjectDirectory?(
    input: ProjectDirectoryListInput,
  ): Promise<RpcResult<ProjectDirectoryListResult>>
  readCodeTrail?(input: ReadCodeTrailInput): Promise<RpcResult<ReadCodeTrailResult>>
  listCodeReviewDecisions?(
    input: CodeReviewDecisionsListInput,
  ): Promise<RpcResult<CodeReviewDecisionsListResult>>
  setCodeReviewDecision?(
    input: CodeReviewDecisionSetInput,
  ): Promise<RpcResult<CodeReviewDecisionSetResult>>
  clearCodeReviewDecisions?(
    input: CodeReviewDecisionsClearInput,
  ): Promise<RpcResult<CodeReviewDecisionsClearResult>>
  rejectWorkspaceHunk?(
    input: WorkspaceHunkRejectInput,
  ): Promise<RpcResult<WorkspaceHunkRejectResult>>
  findWorkspaceSymbolDefinitions?(
    input: WorkspaceSymbolDefinitionsInput,
  ): Promise<RpcResult<WorkspaceSymbolDefinitionsResult>>
}
