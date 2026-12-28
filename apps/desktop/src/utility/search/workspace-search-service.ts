import { performance } from 'node:perf_hooks'

import {
  conversationMentionPreviewInputSchema,
  conversationMentionPreviewResultSchema,
  conversationMentionSearchInputSchema,
  conversationMentionSearchResultSchema,
  WORKSPACE_FILE_MENTION_MAX_RESULTS,
  WORKSPACE_SEARCH_MAX_FILE_RESULTS,
  WORKSPACE_SEARCH_MAX_RESULTS,
  WORKSPACE_SEARCH_TIMEOUT_MS,
  WORKSPACE_SEARCH_WIRE_BUDGET_BYTES,
  workspaceFileSearchInputSchema,
  workspaceFileSearchResultSchema,
  workspaceSymbolDefinitionsInputSchema,
  type ConversationMentionPreviewInput,
  type ConversationMentionPreviewResult,
  type ConversationMentionSearchInput,
  type ConversationMentionSearchResult,
  type RpcResult,
  type WorkspaceFileSearchInput,
  type WorkspaceFileSearchResult,
  type WorkspaceSearchHit,
  type WorkspaceSearchInput,
  type WorkspaceSearchResult,
  type WorkspaceSymbolDefinitionsInput,
  type WorkspaceSymbolDefinitionsResult,
} from '@pact/contracts'
import {
  trimHitsToWireBudget,
  type ProjectCatalogRepository,
  type SearchRepository,
  type SessionRepository,
} from '@pact/persistence'

import type { SessionWorkspaceRootResolver } from '../session-workspace/session-workspace-root'
import type { WorkspaceFileSearch } from './workspace-file-search'

import { searchWorkspaceSymbolDefinitions } from './symbol-definition-search'

export interface WorkspaceSearchServiceOptions {
  readonly projects: ProjectCatalogRepository
  readonly sessions: SessionRepository
  readonly searchRepository: SearchRepository
  readonly fileSearch: WorkspaceFileSearch
  readonly resolveSessionWorkspaceRoot: SessionWorkspaceRootResolver
  readonly timeoutMs?: number | undefined
}

const RESERVED_FILE_SLOTS = 8

function mergeAndBudgetHits(
  dbHits: readonly WorkspaceSearchHit[],
  fileHits: readonly WorkspaceSearchHit[],
  limit: number,
  alreadyTruncated: boolean,
): { hits: WorkspaceSearchHit[]; truncated: boolean } {
  let combined: WorkspaceSearchHit[]
  let truncated = alreadyTruncated

  if (dbHits.length + fileHits.length <= limit) {
    combined = [...dbHits, ...fileHits]
  } else {
    truncated = true
    const maxFiles = Math.min(
      fileHits.length,
      WORKSPACE_SEARCH_MAX_FILE_RESULTS,
      Math.min(RESERVED_FILE_SLOTS, limit),
    )
    const maxDb = Math.max(0, limit - maxFiles)
    const keptDb = dbHits.slice(0, maxDb)
    const remainingSlots = Math.max(0, limit - keptDb.length)
    const keptFiles = fileHits.slice(0, Math.min(WORKSPACE_SEARCH_MAX_FILE_RESULTS, remainingSlots))
    combined = [...keptDb, ...keptFiles]
  }

  const budgeted = trimHitsToWireBudget(combined, WORKSPACE_SEARCH_WIRE_BUDGET_BYTES)
  return {
    hits: budgeted.hits,
    truncated: truncated || budgeted.truncated,
  }
}

export class WorkspaceSearchService {
  private readonly timeoutMs: number

  constructor(private readonly options: WorkspaceSearchServiceOptions) {
    this.timeoutMs = Math.max(50, options.timeoutMs ?? WORKSPACE_SEARCH_TIMEOUT_MS)
  }

  async search(
    input: WorkspaceSearchInput,
    remoteRestricted = false,
  ): Promise<RpcResult<WorkspaceSearchResult>> {
    const startedAt = performance.now()
    const project = this.options.projects.find(input.projectId)
    if (!project) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Project does not exist.' },
      }
    }
    if (project.archivedAt) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Archived Projects cannot be searched.' },
      }
    }

    const limit = Math.min(
      WORKSPACE_SEARCH_MAX_RESULTS,
      Math.max(1, input.limit ?? WORKSPACE_SEARCH_MAX_RESULTS),
    )
    const trimmedQuery = input.query.trim()
    if (!trimmedQuery) {
      return {
        ok: true,
        value: {
          query: '',
          hits: [],
          truncated: false,
        },
      }
    }

    const dbResult = this.options.searchRepository.search({
      projectId: input.projectId,
      query: trimmedQuery,
      limit,
      includeArchived: !remoteRestricted,
    })

    let fileHits: WorkspaceSearchHit[] = []
    let fileTruncated = false

    const remainingMs = Math.floor(this.timeoutMs - (performance.now() - startedAt))
    const activeSession = input.activeSessionId
      ? this.options.sessions.find(input.activeSessionId)
      : undefined
    if (activeSession?.status === 'archived') {
      // A history view does not search live files in its former checkout.
    } else if (remainingMs <= 10) {
      fileTruncated = true
    } else {
      const effectiveCwd = this.resolveEffectiveCwd(
        project.id,
        project.directoryPath,
        input.activeSessionId,
      )
      const controller = new AbortController()
      const deadline = setTimeout(
        () => controller.abort(new Error('Workspace file search deadline exceeded.')),
        remainingMs,
      )
      deadline.unref?.()
      try {
        const files = await this.options.fileSearch.searchFiles({
          remoteRestricted,
          projectId: project.id,
          projectKind: project.kind,
          effectiveCwd,
          query: trimmedQuery,
          limit: Math.min(limit, WORKSPACE_SEARCH_MAX_FILE_RESULTS),
          signal: controller.signal,
        })
        fileHits = files.hits
        fileTruncated = files.truncated
      } catch {
        fileTruncated = true
      } finally {
        clearTimeout(deadline)
      }
    }

    const merged = mergeAndBudgetHits(
      dbResult.hits,
      fileHits,
      limit,
      dbResult.truncated || fileTruncated,
    )

    return {
      ok: true,
      value: {
        query: trimmedQuery,
        hits: merged.hits,
        truncated: merged.truncated,
      },
    }
  }

  async searchFiles(
    input: WorkspaceFileSearchInput,
    remoteRestricted = false,
  ): Promise<RpcResult<WorkspaceFileSearchResult>> {
    const parsed = workspaceFileSearchInputSchema.safeParse(input)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid workspace file search query.' },
      }
    }
    const project = this.options.projects.find(parsed.data.projectId)
    if (!project) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Project does not exist.' },
      }
    }
    if (project.archivedAt) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Archived Projects cannot be searched.' },
      }
    }

    const effectiveCwd = this.resolveEffectiveCwd(
      project.id,
      project.directoryPath,
      parsed.data.activeSessionId,
    )
    const limit = Math.min(WORKSPACE_FILE_MENTION_MAX_RESULTS, Math.max(1, parsed.data.limit ?? 12))
    const controller = new AbortController()
    const deadline = setTimeout(
      () => controller.abort(new Error('Workspace file search deadline exceeded.')),
      Math.max(this.timeoutMs, 1_500),
    )
    deadline.unref?.()
    try {
      const result = await this.options.fileSearch.searchFilesForMention({
        remoteRestricted,
        projectKind: project.kind,
        effectiveCwd,
        query: parsed.data.query,
        limit,
        signal: controller.signal,
      })
      return {
        ok: true,
        value: workspaceFileSearchResultSchema.parse(result),
      }
    } catch {
      return {
        ok: true,
        value: {
          query: parsed.data.query.trim(),
          hits: [],
          truncated: true,
        },
      }
    } finally {
      clearTimeout(deadline)
    }
  }

  searchConversationMentions(
    input: ConversationMentionSearchInput,
  ): RpcResult<ConversationMentionSearchResult> {
    const parsed = conversationMentionSearchInputSchema.safeParse(input)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid conversation mention search request.' },
      }
    }
    const project = this.options.projects.find(parsed.data.projectId)
    if (!project) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Project does not exist.' },
      }
    }
    if (project.archivedAt) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Archived Projects cannot be searched.' },
      }
    }
    const activeSession = this.options.sessions.find(parsed.data.activeSessionId)
    if (activeSession?.parentSessionId) {
      return {
        ok: true,
        value: {
          query: parsed.data.query,
          currentProjectHits: [],
          otherProjectHits: [],
          truncated: false,
        },
      }
    }
    const result = this.options.sessions.searchConversationMentions(parsed.data)
    return {
      ok: true,
      value: conversationMentionSearchResultSchema.parse(result),
    }
  }

  readConversationMentionPreview(
    input: ConversationMentionPreviewInput,
  ): RpcResult<ConversationMentionPreviewResult> {
    const parsed = conversationMentionPreviewInputSchema.safeParse(input)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid conversation preview request.' },
      }
    }
    const project = this.options.projects.find(parsed.data.projectId)
    if (!project || project.archivedAt) {
      return {
        ok: false,
        error: { code: 'CONFLICT', message: 'Project is unavailable.' },
      }
    }
    const activeSession = this.options.sessions.find(parsed.data.activeSessionId)
    if (activeSession?.parentSessionId) {
      return {
        ok: true,
        value: { status: 'unavailable', reason: 'side_chat' },
      }
    }
    const result = this.options.sessions.buildConversationAttachmentSnapshot({
      activeProjectId: parsed.data.projectId,
      activeSessionId: parsed.data.activeSessionId,
      targetSessionId: parsed.data.targetSessionId,
    })
    return {
      ok: true,
      value: conversationMentionPreviewResultSchema.parse(result),
    }
  }

  async findSymbolDefinitions(
    rawInput: WorkspaceSymbolDefinitionsInput,
    remoteRestricted = false,
    callerKey?: string,
  ): Promise<RpcResult<WorkspaceSymbolDefinitionsResult>> {
    const parsed = workspaceSymbolDefinitionsInputSchema.safeParse(rawInput)
    if (!parsed.success) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'Invalid symbol definition query.' },
      }
    }
    const session = this.options.sessions.find(parsed.data.sessionId)
    if (!session || session.status === 'archived') {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'This Session is unavailable.' },
      }
    }
    const project = this.options.projects.find(session.projectId)
    if (!project || project.archivedAt) {
      return {
        ok: false,
        error: { code: 'VALIDATION', message: 'This Project is unavailable.' },
      }
    }
    const effectiveCwd = this.options.resolveSessionWorkspaceRoot(session, project).effectiveCwd
    const result = await searchWorkspaceSymbolDefinitions({
      callerKey,
      remoteRestricted,
      request: parsed.data,
      projectKind: project.kind,
      effectiveCwd,
    })
    return { ok: true, value: result }
  }

  private resolveEffectiveCwd(
    projectId: string,
    projectDirectoryPath: string,
    activeSessionId: string | undefined,
  ): string {
    if (!activeSessionId) return projectDirectoryPath
    const session = this.options.sessions.find(activeSessionId)
    if (!session || session.projectId !== projectId) return projectDirectoryPath
    return this.options.resolveSessionWorkspaceRoot(session, {
      id: projectId,
      directoryPath: projectDirectoryPath,
    }).effectiveCwd
  }
}
