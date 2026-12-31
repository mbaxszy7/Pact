import { randomUUID } from 'node:crypto'
import { isAbsolute, relative, resolve, sep } from 'node:path'

import type {
  AgentCollaborationSourceReader,
  AgentPromptEnvelope,
  AgentPromptImage,
  AgentRunInput,
  AgentSourceReadForm,
  RunLifecycleKernel,
} from '@pact/agent-runtime'
import type {
  CollaborationTask,
  CollaborationTurnAuthorization,
  NativeInputField,
  NativePermissionRequest,
  NativeUserInputRequest,
  NormalizedAgentEvent,
  SessionPermissionMode,
} from '@pact/contracts'

import { agentPromptImageGroups } from '@pact/agent-runtime'
import {
  LEAD_DELEGATION_MCP_INSTRUCTION,
  nativeInputDetailsSchema,
  nativeInputValueSchema,
  nativePermissionRequestSchema,
} from '@pact/contracts'

import type { AgyAcpConnection, AgyIngress } from '../agy-acp-connection'
import type { NativePermissionWait } from '../native-permission-wait'
import type { AgyAdapterRuntime } from './adapter-runtime'
import type { AgyRunMcpServer } from './peer-mcp-server'

import { AgentExecutionError } from '../agent-execution-error'
import { buildSourceInstructions, collaborationInstructions } from '../collaboration-prompt'
import { cutoffSourceNavigator } from '../frozen-source-reader'
import { collectAgyTargetPaths } from '../native-file-changes'
import { agyPromptInput, nativeImagePreparationBytes } from '../native-image-content'
import {
  formatRedactedApprovalArguments,
  nativeApprovalDisplayFits,
  safeNativePermissionText,
} from '../native-permission-wait'
import { mergePlainArgsRecords, validateAgyFrame } from './frame-validator'
import {
  classifyAgyFileOperation,
  confirmedAgySkillFiles,
  extractAgyPathEvidenceFromArgs,
} from './role-readonly-guard'
import {
  AGY_PLAN_SUBMISSION_INSTRUCTIONS,
  AGY_READ_ONLY_STAGE_INSTRUCTIONS,
  AGY_ROLE_READ_ONLY_INSTRUCTIONS,
  asString,
  isPlainObject,
  type AcpConfigOptionEntry,
  type AcpSessionDescriptor,
  type ActiveAgyRun,
  type AgyToolState,
  type ValidatedAgyFrame,
} from './types'

export function parseAcpSessionDescriptor(
  result: object,
  fallbackSessionId?: string,
): AcpSessionDescriptor {
  const sessionId = asString(Reflect.get(result, 'sessionId')) ?? fallbackSessionId
  if (!sessionId || sessionId.length > 1024) {
    throw new AgentExecutionError(
      'protocol_error',
      'Antigravity ACP server did not return a valid sessionId.',
      false,
    )
  }
  const modesRaw = Reflect.get(result, 'modes')
  const currentModeId = isPlainObject(modesRaw) ? asString(modesRaw.currentModeId) : undefined
  const availableModes =
    isPlainObject(modesRaw) && Array.isArray(modesRaw.availableModes)
      ? modesRaw.availableModes
          .map((entry) =>
            typeof entry === 'string'
              ? entry
              : isPlainObject(entry)
                ? asString(entry.id ?? entry.modeId)
                : undefined,
          )
          .filter((id): id is string => Boolean(id))
      : undefined

  const modelsRaw = Reflect.get(result, 'models')
  const currentModelId = isPlainObject(modelsRaw) ? asString(modelsRaw.currentModelId) : undefined
  const availableModels =
    isPlainObject(modelsRaw) && Array.isArray(modelsRaw.availableModels)
      ? modelsRaw.availableModels
          .map((entry) =>
            typeof entry === 'string'
              ? entry
              : isPlainObject(entry)
                ? asString(entry.modelId ?? entry.id)
                : undefined,
          )
          .filter((id): id is string => Boolean(id))
      : undefined

  const configOptions = parseConfigOptions(Reflect.get(result, 'configOptions'))
  return {
    sessionId,
    currentModeId,
    availableModes,
    currentModelId,
    availableModels,
    configOptions,
  }
}

export function parseConfigOptions(raw: unknown): AcpConfigOptionEntry[] {
  if (!Array.isArray(raw) || raw.length > 32) return []
  const entries: AcpConfigOptionEntry[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) continue
    const id = asString(item.id ?? item.configId)
    if (!id) continue
    const currentValue = asString(item.currentValue ?? item.value)
    const rawOptions = Array.isArray(item.options) ? item.options : undefined
    const options =
      rawOptions && rawOptions.length <= 128
        ? rawOptions
            .map((opt) => {
              if (!isPlainObject(opt)) return undefined
              const val = asString(opt.value ?? opt.id)
              if (!val) return undefined
              const mapped: { value: string; name?: string | undefined } = { value: val }
              const optName = asString(opt.name)
              if (optName) mapped.name = optName
              return mapped
            })
            .filter((opt): opt is { value: string; name?: string | undefined } => opt !== undefined)
        : undefined
    entries.push({ id, currentValue, options })
  }
  return entries
}

function collectAmbiguousPermissionOptionIds(options: readonly unknown[]): Set<string> {
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const option of options) {
    if (!isPlainObject(option)) continue
    const optionId = asString(option.optionId)
    if (!optionId) continue
    if (seen.has(optionId)) {
      duplicates.add(optionId)
    } else {
      seen.add(optionId)
    }
  }
  return duplicates
}

export function findRejectOnceOptionId(options: unknown): string | undefined {
  if (!Array.isArray(options) || options.length === 0 || options.length > 32) return undefined
  const ambiguousIds = collectAmbiguousPermissionOptionIds(options)
  for (const option of options) {
    if (!isPlainObject(option)) continue
    const optionId = asString(option.optionId)
    if (!optionId || optionId.length > 80 || ambiguousIds.has(optionId)) continue
    const rawKind = option.kind
    if (typeof rawKind === 'string' && rawKind.length > 0) {
      if (rawKind === 'reject_once') return optionId
      continue
    }
    if (rawKind !== undefined) continue
    if (optionId === 'deny' || optionId === 'reject_once') {
      return optionId
    }
  }
  return undefined
}

export function findAllowOnceOptionId(options: unknown): string | undefined {
  if (!Array.isArray(options) || options.length === 0 || options.length > 32) return undefined
  const ambiguousIds = collectAmbiguousPermissionOptionIds(options)
  for (const option of options) {
    if (!isPlainObject(option)) continue
    const optionId = asString(option.optionId)
    if (!optionId || optionId.length > 80 || ambiguousIds.has(optionId)) continue
    const rawKind = option.kind
    if (typeof rawKind === 'string' && rawKind.length > 0) {
      // NEVER auto-select or expose `allow_always` as session-scoped because Antigravity persists it globally.
      if (rawKind === 'allow_once') return optionId
      continue
    }
    if (rawKind !== undefined) continue
    if (optionId === 'allow_always') continue
    if (optionId === 'allow' || optionId === 'allow_once') {
      return optionId
    }
  }
  return undefined
}

function displayApprovalPath(path: string, cwd: string): string {
  if (path.split(/[\\/]/u).includes('..')) return isAbsolute(path) ? path : cwd + sep + path
  const absolute = isAbsolute(path) ? path : resolve(cwd, path)
  const local = relative(cwd, absolute)
  return isAbsolute(local) || local === '..' || local.startsWith(`..${sep}`)
    ? absolute
    : local || '.'
}

const localFileTools = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'delete_file',
  'move_file',
  'rename_file',
  'write',
  'edit',
  'delete',
  'move',
  'rename',
  'mv',
])
const localReadTools = new Set([
  'ls',
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'read',
  'list_dir',
  'list_directory',
])
const localSearchTools = new Set(['find_by_name', 'grep_search', 'search_files', 'glob', 'grep'])

function agyApprovalDetails(
  toolCall: Record<string, unknown>,
  toolName: string,
  cwd: string,
  validated: ValidatedAgyFrame,
  tracked?: AgyToolState,
) {
  const wrapper = validated.mcpWrapper
  const wrapped = wrapper?.kind === 'valid' ? wrapper : undefined
  const evidence = wrapped?.argsEvidence ?? validated.argsEvidence
  const incoming = wrapped
    ? (wrapped.unwrappedArgs ?? {})
    : evidence.kind === 'present'
      ? evidence.args
      : {}
  const merged = mergePlainArgsRecords(tracked?.mergedArgs, incoming)
  const args = merged.kind === 'ok' ? merged.args : incoming
  const lines = [`Tool: ${toolName}`]
  let complete =
    merged.kind === 'ok' &&
    !tracked?.argsConflicted &&
    !tracked?.toolIdentityConflicted &&
    !tracked?.denyPendingPermissions &&
    !validated.explicitToolNameInvalid &&
    wrapper?.kind !== 'invalid' &&
    validated.argsEvidence.kind !== 'invalid_or_conflict' &&
    evidence.kind !== 'invalid_or_conflict'
  const name = toolName.trim().toLowerCase()
  const hasToolIdentity = Boolean(
    validated.explicitToolName ||
    tracked?.explicitToolName ||
    wrapped ||
    asString(toolCall.name)?.trim() ||
    asString(toolCall.title)?.trim(),
  )
  if (!name || !hasToolIdentity) complete = false
  const kind = asString(toolCall.kind)?.trim().toLowerCase() ?? tracked?.observedKind
  const identity =
    (validated.explicitToolName || tracked?.explicitToolName) && name.startsWith('mcp__')
      ? toolName.slice(5).split('__')
      : (validated.explicitToolName || tracked?.explicitToolName) && toolName.includes('/')
        ? toolName.split('/')
        : undefined
  const server =
    wrapped?.serverName ??
    identity?.[0] ??
    asString(args.ServerName ?? args.serverName ?? args.server_name)
  const tool =
    wrapped?.toolName ??
    (identity
      ? identity.slice(1).join(name.startsWith('mcp__') ? '__' : '/')
      : asString(args.ToolName ?? args.toolName ?? args.tool_name))
  const mcp = Boolean(
    wrapper ||
    identity ||
    name === 'call_mcp_tool' ||
    name.startsWith('mcp__') ||
    server !== undefined ||
    tool !== undefined,
  )
  // Only the outer ACP locations and content have file semantics for arbitrary MCP calls.
  const collected = collectAgyTargetPaths(
    mcp ? { locations: toolCall.locations, content: toolCall.content } : toolCall,
  )
  const showPaths = (label: string, values: Iterable<string>) => {
    const displayed = new Set(Array.from(values, (value) => displayApprovalPath(value, cwd)))
    for (const path of displayed) lines.push(`${label}: ${path}`)
    return displayed.size
  }
  if (tracked) {
    const prior = collectAgyTargetPaths({ locations: tracked.locations, content: tracked.content })
    collected.paths.push(...prior.paths)
    if (!prior.complete) complete = false
  }
  if (!collected.complete) complete = false
  if (mcp) {
    if (server) lines.push(`MCP server: ${server}`)
    if (tool) lines.push(`MCP tool: ${tool}`)
    showPaths('Path', collected.paths)
    const formatted = formatRedactedApprovalArguments(args)
    lines.push(`Arguments: ${formatted.text}`)
    return {
      rawDetail: lines.join('\n'),
      complete: complete && Boolean(server?.trim() && tool?.trim()) && formatted.complete,
    }
  }

  const scalar = (label: string, ...keys: string[]) => {
    const values = new Set<string>()
    for (const key of keys) {
      if (!Object.hasOwn(args, key) || args[key] === undefined) continue
      const value = asString(args[key])
      if (!value?.trim()) {
        complete = false
        continue
      }
      values.add(value)
    }
    if (values.size > 1) complete = false
    for (const value of values) lines.push(`${label}: ${value}`)
    return values.size > 0
  }
  const command = scalar('Command', 'CommandLine', 'commandLine', 'command', 'cmd')
  scalar(
    'Working directory',
    'Cwd',
    'cwd',
    'WorkingDirectory',
    'workingDirectory',
    'working_directory',
  )
  const paths = extractAgyPathEvidenceFromArgs(args)
  const targets = new Set([
    ...paths.paths,
    ...collected.paths,
    ...(tracked?.observedTargetPaths ?? []),
  ])
  const sourcePaths = [...paths.moveSourcePaths, ...(tracked?.observedMoveSourcePaths ?? [])]
  const destPaths = [...paths.moveDestPaths, ...(tracked?.observedMoveDestPaths ?? [])]
  const sources = showPaths('Source', sourcePaths)
  const destinations = showPaths('Destination', destPaths)
  const endpoints = new Set([...sourcePaths, ...destPaths])
  showPaths(
    'Path',
    [...targets].filter((path) => !endpoints.has(path)),
  )
  const url = scalar('URL', 'Url', 'url', 'Uri', 'uri')
  const query = scalar('Query', 'Query', 'query', 'searchQuery', 'SearchQuery', 'search_query')
  const pattern = scalar('Pattern', 'Pattern', 'pattern')
  const glob = scalar('Glob', 'Glob', 'glob')
  const operation = classifyAgyFileOperation({
    verifiedName: name,
    verifiedKind: undefined,
    hasDiff: false,
    hasUnambiguousMoveKey: paths.hasUnambiguousMoveKey,
    hasGenericMoveKey: paths.hasGenericMoveKey,
  })
  const move = operation.isMoveOrRename || kind === 'move' || kind === 'rename'
  const fileTool = operation.isFileEditTool || ['write', 'edit', 'delete'].includes(name)
  const commandTool = ['run_command', 'execute_command', 'bash', 'shell'].includes(name)
  const fetchTool = ['fetch_url', 'read_url_content', 'web_fetch'].includes(name)
  const searchTool = ['web_search', 'search_web'].includes(name)
  if (
    tracked?.observedTargetEvidenceIncomplete ||
    !paths.complete ||
    ((localReadTools.has(name) || kind === 'read') && !targets.size) ||
    ((localSearchTools.has(name) || kind === 'search') &&
      !(targets.size || pattern || query || glob)) ||
    ((fileTool || ['write', 'edit', 'delete'].includes(kind ?? '')) && !targets.size) ||
    (move && (sources !== 1 || destinations !== 1)) ||
    (!move &&
      (fileTool || localReadTools.has(name)) &&
      new Set(Array.from(targets, (path) => displayApprovalPath(path, cwd))).size > 1) ||
    ((commandTool || kind === 'execute') && !command) ||
    ((fetchTool || kind === 'fetch') && !url) ||
    (searchTool && !query)
  )
    complete = false

  // Only a known built-in name makes the extracted targets sufficient for approval.
  const builtIn =
    (validated.explicitToolName || tracked?.explicitToolName) &&
    (commandTool ||
      fetchTool ||
      searchTool ||
      localFileTools.has(name) ||
      localReadTools.has(name) ||
      localSearchTools.has(name))
  if (!builtIn) {
    const formatted = formatRedactedApprovalArguments(args)
    complete &&= formatted.complete
    lines.push(`Arguments: ${formatted.text}`)
  }
  return { rawDetail: lines.join('\n'), complete }
}

export function buildAgyPermissionCard(
  params: Record<string, unknown>,
  cwd: string,
  validated?: ValidatedAgyFrame,
  tracked?: AgyToolState,
): {
  request: Omit<NativePermissionRequest, 'id' | 'createdAt'>
  responses: Map<string, object>
  allowDecisionIds: ReadonlySet<string>
} {
  const toolCall = isPlainObject(params.toolCall) ? params.toolCall : {}
  let toolName = asString(toolCall.name) || asString(toolCall.title) || 'tool'
  let rawDetail: string
  let complete: boolean
  try {
    validated ??= validateAgyFrame(
      {
        kind: 'server_request',
        seq: 0,
        rpcId: 0,
        method: 'session/request_permission',
        message: { params },
      },
      undefined,
      undefined,
      undefined,
    )
    toolName =
      validated.mcpWrapper?.kind === 'valid'
        ? validated.mcpWrapper.canonicalToolName
        : (asString(toolCall.name) ??
          validated.explicitToolName ??
          tracked?.explicitToolName ??
          toolName)
    const details = agyApprovalDetails(toolCall, toolName, cwd, validated, tracked)
    rawDetail = details.rawDetail
    complete = details.complete
  } catch {
    // Non-JSON payloads cannot authorize a call, but the native request still needs a reply.
    rawDetail = `Tool: ${toolName}\nArguments: [unrepresentable arguments]`
    complete = false
  }
  const rawTitle = asString(toolCall.title) ?? `Antigravity wants to run ${toolName}`
  const title = safeNativePermissionText(rawTitle, 240) || 'Antigravity permission request'
  const detailComplete = complete && nativeApprovalDisplayFits(rawDetail, 2048)
  const allowOnceOptionId = detailComplete ? findAllowOnceOptionId(params.options) : undefined
  const rejectOnceOptionId = findRejectOnceOptionId(params.options)

  const actions: NonNullable<NativePermissionRequest['actions']> = []
  const responses = new Map<string, object>()

  if (allowOnceOptionId) {
    actions.push({
      id: 'agy-allow-once',
      label: 'Allow once',
      kind: 'allow',
    })
    responses.set('agy-allow-once', {
      outcome: { outcome: 'selected', optionId: allowOnceOptionId },
    })
  }
  if (rejectOnceOptionId) {
    actions.push({
      id: 'agy-reject-once',
      label: 'Decline and continue',
      kind: 'decline',
    })
    responses.set('agy-reject-once', {
      outcome: { outcome: 'selected', optionId: rejectOnceOptionId },
    })
  }
  actions.push({
    id: 'agy-cancel',
    label: 'Cancel this turn',
    kind: 'cancel',
  })
  responses.set('agy-cancel', { outcome: { outcome: 'cancelled' } })

  const request = {
    kind: 'approval' as const,
    title,
    detail: safeNativePermissionText(rawDetail, 2048),
    actions,
    defaultToNo: true,
  }
  const identity = {
    id: randomUUID(),
    operationId: randomUUID(),
    createdAt: new Date().toISOString(),
  }
  if (
    !detailComplete ||
    !nativePermissionRequestSchema.safeParse({ ...request, ...identity }).success
  ) {
    if (allowOnceOptionId) {
      actions.shift()
      responses.delete('agy-allow-once')
    }
    const reason = complete
      ? 'the complete details exceed the display budget'
      : 'the tool target or arguments are missing or invalid'
    request.detail =
      safeNativePermissionText(rawDetail, 320) + `\nApproval is disabled because ${reason}.`
  }
  nativePermissionRequestSchema.parse({ ...request, ...identity })
  const allowDecisionIds = new Set(
    actions.filter((action) => action.kind === 'allow').map((action) => action.id),
  )
  return { request, responses, allowDecisionIds }
}

function choicesFromAgySchema(
  schema: Record<string, unknown>,
): NonNullable<NativeInputField['options']> | undefined {
  const source = schema.enum ?? schema.oneOf ?? schema.anyOf
  if (source === undefined) return undefined
  if (!Array.isArray(source) || source.length === 0 || source.length > 64) {
    throw new Error('The native Antigravity enum schema is unsupported.')
  }
  const choices = source.map((entry, index) => {
    const value = isPlainObject(entry) ? entry.const : entry
    if (typeof value !== 'string') {
      throw new Error('Only string selectable values can be represented faithfully.')
    }
    const label =
      isPlainObject(entry) && typeof entry.title === 'string'
        ? entry.title
        : Array.isArray(schema.enumNames) && typeof schema.enumNames[index] === 'string'
          ? schema.enumNames[index]
          : value
    const choice: NonNullable<NativeInputField['options']>[number] = { value, label }
    if (isPlainObject(entry) && typeof entry.description === 'string') {
      choice.description = entry.description
    }
    return choice
  })
  if (new Set(choices.map((c) => c.value)).size !== choices.length) {
    throw new Error('Duplicate native selectable values are unsupported.')
  }
  return choices
}

function parseAgyFormField(id: string, raw: unknown, required: boolean): NativeInputField {
  if (
    !isPlainObject(raw) ||
    '$ref' in raw ||
    '$defs' in raw ||
    'allOf' in raw ||
    'not' in raw ||
    'if' in raw ||
    'then' in raw ||
    'else' in raw
  ) {
    throw new Error('This native Antigravity form needs a deeper schema UI that is not supported.')
  }
  const title = typeof raw.title === 'string' && raw.title ? raw.title : id
  if (
    raw.writeOnly === true ||
    raw.format === 'password' ||
    /(?:^|[ _-])(?:password|api[ _-]?key|access[ _-]?token|refresh[ _-]?token|client[ _-]?secret|authorization|cookie)(?:$|[ _-])/iu.test(
      `${id} ${title}`,
    )
  ) {
    throw new Error(
      'Authentication credentials must be entered in the native browser flow, not a Pact form.',
    )
  }
  let type: NativeInputField['type']
  let choices: NativeInputField['options']
  if (raw.type === 'array') {
    if (
      !isPlainObject(raw.items) ||
      (raw.items.type !== undefined && raw.items.type !== 'string') ||
      '$ref' in raw.items
    ) {
      throw new Error('Only string selection arrays are supported by the native form UI.')
    }
    choices = choicesFromAgySchema(raw.items)
    if (!choices) throw new Error('A native array field must supply selectable options.')
    type = 'multi-select'
  } else {
    choices = choicesFromAgySchema(raw)
    type = choices
      ? 'select'
      : raw.type === 'string'
        ? 'text'
        : raw.type === 'number'
          ? 'number'
          : raw.type === 'integer'
            ? 'integer'
            : raw.type === 'boolean'
              ? 'boolean'
              : (() => {
                  throw new Error('This native Antigravity form field type is unsupported.')
                })()
  }
  const constraints = [
    typeof raw.minimum === 'number' ? `Minimum: ${raw.minimum}` : undefined,
    typeof raw.maximum === 'number' ? `Maximum: ${raw.maximum}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ')
  const description = [
    typeof raw.description === 'string' ? raw.description : undefined,
    constraints || undefined,
  ]
    .filter(Boolean)
    .join('\n')

  return {
    id,
    label: title,
    ...(description ? { description } : {}),
    type,
    required,
    ...(raw.allowOther === true ? { allowOther: true } : {}),
    ...(choices ? { options: choices } : {}),
    ...('default' in raw ? { default: nativeInputValueSchema.parse(raw.default) } : {}),
  }
}

export function agyElicitationRequest(params: Record<string, unknown>): NativeUserInputRequest {
  const mode = params.mode ?? 'form'
  const server = typeof params.serverName === 'string' && params.serverName ? params.serverName : ''
  const defaultTitle = server ? `Antigravity · ${server}` : 'Antigravity needs your input'
  const title = safeNativePermissionText(
    typeof params.title === 'string' && params.title ? params.title : defaultTitle,
    240,
  )
  const message = typeof params.message === 'string' ? params.message : ''

  if (mode === 'url') {
    const url = asString(params.url)
    if (!url) throw new Error('Native authorization URL is unavailable.')
    const parsed = new URL(url)
    if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      throw new Error('The native authorization URL is unsupported.')
    }
    const publicDetails = nativeInputDetailsSchema.parse({
      kind: 'url',
      title,
      message: safeNativePermissionText(message, 8192),
      fields: [],
      url,
    })
    return publicDetails
  }

  if (typeof mode !== 'string' || mode !== 'form') {
    throw new Error('This native Antigravity elicitation mode is unsupported.')
  }
  const schema = params.requestedSchema
  if (
    !isPlainObject(schema) ||
    schema.type !== 'object' ||
    !isPlainObject(schema.properties) ||
    '$ref' in schema ||
    '$defs' in schema ||
    'allOf' in schema ||
    'anyOf' in schema ||
    'oneOf' in schema
  ) {
    throw new Error('This native Antigravity form needs a deeper schema UI that is not supported.')
  }
  const required = schema.required ?? []
  const properties = schema.properties
  if (
    !Array.isArray(required) ||
    !required.every((key) => typeof key === 'string') ||
    Object.keys(properties).length === 0 ||
    Object.keys(properties).length > 32
  ) {
    throw new Error('The native Antigravity form field list is unsupported.')
  }
  if (required.some((key) => !Object.hasOwn(properties, key))) {
    throw new Error('The native Antigravity form requires an undeclared field.')
  }
  const fields = Object.entries(properties).map(([id, field]) =>
    parseAgyFormField(id, field, required.includes(id)),
  )
  const publicDetails = nativeInputDetailsSchema.parse({
    kind: 'form',
    title,
    message: safeNativePermissionText(message, 8192),
    fields,
  })
  return {
    ...publicDetails,
    requestedSchema: schema,
  }
}

export function buildAgyTurnSystemAppend(params: {
  readonly runPurpose?: AgentRunInput['runPurpose']
  readonly workflow: CollaborationTask | undefined
  readonly authorization: CollaborationTurnAuthorization | undefined
  readonly readOnlyStage: boolean
  readonly roleReadOnly?: boolean | undefined
  readonly planModeStage: boolean
  readonly leadReadOnly?: boolean | undefined
  readonly isLeadRoot?: boolean | undefined
  readonly mcpServer: AgyRunMcpServer
  readonly roleInstructions?: string | undefined
  readonly compactRoster?: string | undefined
}): {
  readonly systemAppend: string
  readonly turnHostAppend: string
  readonly includedRoster: string | undefined
  readonly systemPromptMeta: Record<string, unknown>
} {
  if (params.runPurpose === 'incremental_triage')
    return { systemAppend: '', turnHostAppend: '', systemPromptMeta: {}, includedRoster: undefined }
  const {
    workflow,
    authorization,
    readOnlyStage,
    roleReadOnly = false,
    planModeStage,
    leadReadOnly,
    isLeadRoot = false,
    mcpServer,
    roleInstructions,
    compactRoster,
  } = params
  const systemAppendParts: string[] = []
  const turnHostAppendParts: string[] = []
  const effectiveReadOnly = readOnlyStage || roleReadOnly
  const canDelegate = mcpServer.allowedToolNames.has('delegate_role')
  const includedRoster = canDelegate ? compactRoster?.trim() : undefined
  const delegateRoleLine =
    effectiveReadOnly && canDelegate
      ? [
          !includedRoster && !workflow ? LEAD_DELEGATION_MCP_INSTRUCTION : undefined,
          'Never use native subagents.',
        ]
          .filter(Boolean)
          .join(' ')
      : undefined
  const readOnlyBlock = readOnlyStage
    ? AGY_READ_ONLY_STAGE_INSTRUCTIONS
    : roleReadOnly
      ? AGY_ROLE_READ_ONLY_INSTRUCTIONS
      : undefined
  const pushHostPart = (part: string): void => {
    systemAppendParts.push(part)
    turnHostAppendParts.push(part)
  }
  if (workflow) {
    pushHostPart(
      collaborationInstructions(workflow, authorization, mcpServer.sourceCapability, {
        leadReadOnly,
        delegationAvailable: canDelegate,
      }),
    )
    if (readOnlyBlock) {
      pushHostPart([readOnlyBlock, delegateRoleLine].filter(Boolean).join('\n'))
    }
    if (planModeStage) {
      pushHostPart(AGY_PLAN_SUBMISSION_INSTRUCTIONS)
    }
  } else {
    if (readOnlyBlock) {
      pushHostPart([readOnlyBlock, delegateRoleLine].filter(Boolean).join('\n'))
    }
    if (mcpServer.allowedToolNames.has('read_collaboration_source')) {
      pushHostPart(buildSourceInstructions(mcpServer.sourceCapability))
    }
  }
  if (roleReadOnly && !readOnlyStage && !planModeStage)
    pushHostPart(
      'This is an ordinary read-only consultation. Answer directly or run read-only diagnostics. Write an implementation plan file only if the user explicitly requests one.',
    )
  const trimmedRoleInstructions = roleInstructions?.trim()
  if (trimmedRoleInstructions) {
    systemAppendParts.push(
      `${isLeadRoot ? 'Lead instructions' : 'Role instructions'}:\n${trimmedRoleInstructions}`,
    )
  }
  if (includedRoster) systemAppendParts.push(includedRoster)
  if (mcpServer.allowedToolNames.has('cancel_task'))
    pushHostPart(
      'List active tasks before cancelling. A cancelling receipt does not confirm termination.',
    )
  if (mcpServer.hasTools) {
    pushHostPart(mcpServer.formatToolUsageInstructions())
  }
  const systemAppend = systemAppendParts.filter(Boolean).join('\n\n')
  const turnHostAppend = turnHostAppendParts.filter(Boolean).join('\n\n')
  const systemPromptMeta = systemAppend
    ? { _meta: { antigravity: { systemPrompt: { append: systemAppend } } } }
    : {}
  return { systemAppend, turnHostAppend, systemPromptMeta, includedRoster }
}

export async function prepareAgyTurnPromptBlocks(params: {
  readonly currentEnvelope: AgentPromptEnvelope
  readonly runId: string
  readonly runSignal: AbortSignal
  readonly workflow: CollaborationTask | undefined
  readonly systemAppend: string
  readonly turnHostAppend?: string | undefined
  readonly includedRoster: string | undefined
  readonly mcpServer: AgyRunMcpServer
  readonly sourceReader: AgentCollaborationSourceReader | undefined
  readonly reservePromptMemory: (bytes: number) => void
}): Promise<{
  readonly promptBlocks: Awaited<ReturnType<typeof agyPromptInput>>
  readonly expectedFullPromptText: string
}> {
  const {
    currentEnvelope,
    runId,
    runSignal,
    workflow,
    systemAppend,
    turnHostAppend,
    mcpServer,
    sourceReader,
    reservePromptMemory,
  } = params
  const images: AgentPromptImage[] = []
  const sourceForm: AgentSourceReadForm | undefined = mcpServer.sourceCapability.sourceReference
    ? 'sourceReference'
    : mcpServer.sourceCapability.nativeRoot
      ? 'nativeRoot'
      : mcpServer.sourceCapability.explicitGrant
        ? 'explicitGrant'
        : undefined
  const navigate =
    sourceReader && sourceForm !== undefined
      ? (target: Parameters<AgentCollaborationSourceReader['navigation']>[0]) =>
          sourceReader.navigation(target, sourceForm)
      : undefined
  const navigateCutoff =
    sourceForm !== undefined ? cutoffSourceNavigator(sourceReader, sourceForm) : undefined

  for (const group of agentPromptImageGroups(currentEnvelope)) {
    images.push(...group.images)
  }
  reservePromptMemory(
    64 * 1024 + Buffer.byteLength(systemAppend, 'utf8') * 2 + nativeImagePreparationBytes(images),
  )
  // Only remove a current-turn copy when this exact roster is in the trusted
  // append. Arbitrary role instructions containing similar text are not proof.
  const omitCompactRoster =
    !mcpServer.allowedToolNames.has('delegate_role') ||
    Boolean(
      params.includedRoster &&
      params.includedRoster === currentEnvelope.compactRoster?.trim() &&
      systemAppend,
    )
  const promptBlocks = await agyPromptInput(currentEnvelope, runSignal, navigate, navigateCutoff, {
    pactRunId: runId,
    ...(omitCompactRoster ? { omitCompactRoster: true } : {}),
  })
  const hostPrefix = (turnHostAppend ?? systemAppend).trim()
  if ((workflow || mcpServer.hasTools) && hostPrefix && promptBlocks[0]?.type === 'text') {
    promptBlocks[0] = {
      type: 'text',
      text: `Pact host instructions for this turn:\n${hostPrefix}\n\n${promptBlocks[0].text}`,
    }
  }
  const expectedFullPromptText = promptBlocks
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n')
    .trim()
  return { promptBlocks, expectedFullPromptText }
}

export interface AgyTurnInteractionRouterHost {
  readonly runtime: AgyAdapterRuntime
  readonly kernel: RunLifecycleKernel
  readonly input: AgentRunInput
  readonly mcpServer: AgyRunMcpServer
  readonly tools: Map<string, AgyToolState>
  readonly approvedBrainPlanCalls: Map<
    string,
    { readonly toolName: string; readonly args: Record<string, unknown> }
  >
  readonly onBrainPlanWriteApproved: (toolCallId: string) => void
  readonly readOnlyStage: boolean
  readonly roleReadOnly?: boolean | undefined
  readonly planModeStage: boolean
  readonly askOnlyStage: boolean
  readonly readOnlyNonInteractive: boolean
  readonly permissionMode: SessionPermissionMode
  readonly signal: AbortSignal
  readonly getActiveRun: () => ActiveAgyRun | undefined
  readonly getResolvedSessionId: () => string | undefined
  readonly getActiveExecutorId: () => string
  readonly isRootFirstByteWritten: () => boolean
  readonly isRootTerminal: () => boolean
  readonly isReplayingHistory: () => boolean
  readonly isHistoricalPrePromptToolCall?: ((toolCallId: string) => boolean) | undefined
  readonly isPrePromptReplayIncomplete?: (() => boolean) | undefined
  readonly getPromptCutoffSeq: () => number | undefined
  readonly arePermissionFramesCurrent?: (() => boolean) | undefined
  readonly waitForPermissionFramesCurrent?:
    | ((signal: AbortSignal, timeoutMs: number) => Promise<boolean>)
    | undefined
  readonly resizeToolStateBytes?: ((state: AgyToolState, nextBytes: number) => void) | undefined
  readonly onRequestTurnCancel?: ((signal: AbortSignal) => Promise<void> | undefined) | undefined
  readonly pushPendingEvent: (event: NormalizedAgentEvent) => void
}

/**
 * Deep module owning ordered ACP server-request validation, permission & elicitation
 * routing, and dynamic foreign-execution revocation for pending interactions (S2-F2/S2-F3).
 */
export class AgyTurnInteractionRouter {
  readonly interactionControllers = new Set<AbortController>()
  private readonly trackedInteractions = new Map<
    AbortController,
    { readonly executionId?: string | undefined; readonly arrivedUnscoped: boolean }
  >()
  private activePermissionRequests = 0

  get allowStrictReadOnlyLocalReads(): boolean {
    const delegatedWfStage = this.host.input.promptEnvelope.delegatedWorkflowSources?.stage
    const hasFrozenDelegatedWf = Boolean(
      delegatedWfStage && !['implement', 'repair', 'collaborate'].includes(delegatedWfStage),
    )
    const hasWorkflowStage = Boolean(
      this.host.input.promptEnvelope.collaboration ||
      this.host.input.promptEnvelope.collaborationAuthorization,
    )
    return (
      this.host.readOnlyStage &&
      !this.host.roleReadOnly &&
      !this.host.planModeStage &&
      !this.host.askOnlyStage &&
      !hasWorkflowStage &&
      !hasFrozenDelegatedWf &&
      !this.host.input.isSideChat &&
      this.host.input.permissionMode === 'full' &&
      this.host.input.runPurpose !== 'incremental_triage' &&
      this.host.input.runPurpose !== 'delegation_clarification'
    )
  }

  constructor(private readonly host: AgyTurnInteractionRouterHost) {}

  isExecutionOwned(meta: {
    readonly executionId?: string | undefined
    readonly arrivedUnscoped: boolean
  }): boolean {
    const activeRun = this.host.getActiveRun()
    if (!activeRun) return true
    if (meta.executionId !== undefined) {
      if (activeRun.knownForeignExecutionIds.has(meta.executionId)) return false
      if (
        activeRun.providerExecutionId !== undefined &&
        activeRun.providerExecutionId !== meta.executionId
      ) {
        return false
      }
    }
    if (
      meta.arrivedUnscoped &&
      activeRun.providerExecutionId === undefined &&
      activeRun.foreignTurnActiveUntilRootBound
    ) {
      return false
    }
    return true
  }

  cancelDisowned(): void {
    for (const [ctrl, meta] of this.trackedInteractions) {
      if (!this.isExecutionOwned(meta)) {
        ctrl.abort()
      }
    }
  }

  abortAll(): void {
    for (const ctrl of this.interactionControllers) {
      ctrl.abort()
    }
    this.interactionControllers.clear()
    this.trackedInteractions.clear()
  }

  handleOrderedServerRequest(params: {
    readonly connection: AgyAcpConnection
    readonly canonicalCwd: string
    readonly permissionWait: NativePermissionWait
    readonly req: Extract<AgyIngress, { kind: 'server_request' }>
  }): boolean {
    const { connection, canonicalCwd, permissionWait, req } = params
    const { method, rpcId, message } = req
    if (method !== 'session/request_permission' && method !== 'elicitation/create') {
      void connection
        .respondError(rpcId, 'Unsupported Antigravity ACP server request.', -32_601)
        .catch(() => undefined)
      return false
    }
    const rawParams = Reflect.get(message, 'params')
    const paramsObjectValid = isPlainObject(rawParams)
    const reqParams = paramsObjectValid ? rawParams : {}
    const activeRun = this.host.getActiveRun()
    const promptCutoffSeq = this.host.getPromptCutoffSeq()

    if (
      activeRun?.promptRpcCompleted ||
      activeRun?.promptReplyReceived ||
      (promptCutoffSeq !== undefined && req.seq > promptCutoffSeq)
    ) {
      if (method === 'session/request_permission') {
        const rejectOnce = findRejectOnceOptionId(reqParams.options)
        void connection
          .respond(
            rpcId,
            rejectOnce
              ? { outcome: { outcome: 'selected', optionId: rejectOnce } }
              : { outcome: { outcome: 'cancelled' } },
          )
          .catch(() => undefined)
      } else {
        void connection.respond(rpcId, { action: 'cancel' }).catch(() => undefined)
      }
      return true
    }

    const resolvedSessionId = this.host.getResolvedSessionId()
    const validated = validateAgyFrame(
      req,
      resolvedSessionId,
      this.host.mcpServer.pinnedTrajectory,
      this.host.mcpServer.minStepIdx,
    )
    const unscopedForeign = Boolean(
      activeRun &&
      activeRun.providerExecutionId === undefined &&
      activeRun.foreignTurnActiveUntilRootBound &&
      validated.executionId === undefined,
    )
    const identityContradicted =
      validated.hasForeignOrInvalidSessionMeta ||
      validated.executionIdInvalid ||
      validated.rootEvidenceContradicted ||
      unscopedForeign ||
      (validated.executionId !== undefined &&
        activeRun?.providerExecutionId !== undefined &&
        validated.executionId !== activeRun.providerExecutionId) ||
      (validated.executionId !== undefined &&
        Boolean(activeRun?.knownForeignExecutionIds.has(validated.executionId)))

    const permRequestInvalid =
      method === 'session/request_permission' &&
      (!paramsObjectValid ||
        identityContradicted ||
        validated.tokens.hasInvalidToken ||
        validated.tokens.hasConflictingTokens ||
        validated.toolCallIdInvalid ||
        validated.argsEvidence.kind === 'invalid_or_conflict' ||
        validated.mcpWrapper?.kind === 'invalid' ||
        (validated.statusPresent &&
          (validated.statusInvalid ||
            validated.status === 'completed' ||
            validated.status === 'failed' ||
            validated.status === 'cancelled')))
    const elicitRequestInvalid =
      method === 'elicitation/create' &&
      (!paramsObjectValid ||
        identityContradicted ||
        validated.tokens.hasInvalidToken ||
        validated.tokens.hasConflictingTokens)

    let preBuiltPermissionCard: ReturnType<typeof buildAgyPermissionCard> | undefined
    let permissionCardValid = false
    if (method === 'session/request_permission' && !permRequestInvalid) {
      try {
        preBuiltPermissionCard = buildAgyPermissionCard(reqParams, canonicalCwd, validated)
        permissionCardValid = true
      } catch {
        permissionCardValid = false
      }
    }

    let preParsedElicitationRequest: NativeUserInputRequest | undefined
    let elicitationPayloadValid = false
    let elicitationParseErrorMessage: string | undefined
    if (method === 'elicitation/create' && !elicitRequestInvalid) {
      try {
        preParsedElicitationRequest = agyElicitationRequest(reqParams)
        elicitationPayloadValid = true
      } catch (error) {
        elicitationPayloadValid = false
        elicitationParseErrorMessage =
          error instanceof Error ? error.message : 'Unsupported Antigravity elicitation schema.'
      }
    }

    const isHistoricalToolCall = (
      tcId: string,
      meta: { readonly executionId?: string | undefined; readonly stepIdx?: number | undefined },
      options?: { readonly deferUnboundExecution?: boolean | undefined },
    ): boolean => {
      if (this.host.isHistoricalPrePromptToolCall?.(tcId)) return true
      if (!this.host.isPrePromptReplayIncomplete?.()) return false
      const liveRun = this.host.getActiveRun()
      const boundProviderExecId = liveRun?.providerExecutionId
      if (
        options?.deferUnboundExecution &&
        liveRun?.resumedExistingSession &&
        meta.executionId !== undefined &&
        boundProviderExecId === undefined
      ) {
        return false
      }
      return !(
        (boundProviderExecId !== undefined && meta.executionId === boundProviderExecId) ||
        (meta.stepIdx !== undefined &&
          this.host.mcpServer.minStepIdx !== undefined &&
          meta.stepIdx >= this.host.mcpServer.minStepIdx) ||
        this.host.tools.has(tcId)
      )
    }
    const isPendingExecutionBind = Boolean(
      activeRun?.resumedExistingSession &&
      validated.executionId !== undefined &&
      activeRun.providerExecutionId === undefined,
    )
    const isHistoricalPermRequest =
      method === 'session/request_permission' &&
      !validated.toolCallIdInvalid &&
      validated.toolCallId !== undefined &&
      isHistoricalToolCall(validated.toolCallId, {
        executionId: validated.executionId,
        stepIdx: validated.stepIdx,
      })

    const tryAcceptCurrentRootTurn = (): void => {
      if (
        activeRun &&
        this.host.isRootFirstByteWritten() &&
        !activeRun.turnAccepted &&
        !activeRun.promptReplyReceived &&
        !this.host.isRootTerminal() &&
        !this.host.isReplayingHistory()
      ) {
        const executorId = this.host.getActiveExecutorId()
        activeRun.turnAccepted = true
        this.host.kernel.recordDispatch('accepted', activeRun.nativeSessionId, executorId)
        this.host.runtime.recordEvidence(
          this.host.input,
          activeRun.nativeSessionId,
          executorId,
          { kind: 'running', source: 'live_runtime' },
          activeRun.nativeTurnId,
        )
        this.host.pushPendingEvent({
          agentId: 'agy',
          type: 'turn.started',
          turnId: this.host.input.runId,
        })
      }
    }

    const requestValidForAcceptance =
      method === 'session/request_permission'
        ? !permRequestInvalid &&
          permissionCardValid &&
          !isHistoricalPermRequest &&
          !isPendingExecutionBind
        : !elicitRequestInvalid && elicitationPayloadValid && !isPendingExecutionBind

    if (requestValidForAcceptance) {
      tryAcceptCurrentRootTurn()
    }

    const interactionMeta = {
      executionId: validated.executionId,
      arrivedUnscoped: validated.executionId === undefined,
    }
    const registerInteraction = (ctrl: AbortController): void => {
      this.interactionControllers.add(ctrl)
      this.trackedInteractions.set(ctrl, interactionMeta)
    }
    const unregisterInteraction = (ctrl: AbortController): void => {
      this.interactionControllers.delete(ctrl)
      this.trackedInteractions.delete(ctrl)
    }
    const isExecutionStillOwned = (): boolean => this.isExecutionOwned(interactionMeta)

    if (method === 'session/request_permission') {
      this.host.runtime.projector
        .handlePermissionRequest({
          connection,
          validated,
          rpcId,
          params: reqParams,
          paramsObjectValid,
          unscopedDuringForeignTurn: unscopedForeign,
          preBuiltCard: preBuiltPermissionCard,
          cwd: canonicalCwd,
          input: this.host.input,
          activeRun,
          getSessionId: this.host.getResolvedSessionId,
          mcpServer: this.host.mcpServer,
          tools: this.host.tools,
          resizeToolStateBytes: this.host.resizeToolStateBytes,
          arePermissionFramesCurrent: this.host.arePermissionFramesCurrent,
          waitForPermissionFramesCurrent: this.host.waitForPermissionFramesCurrent,
          approvedBrainPlanCalls: this.host.approvedBrainPlanCalls,
          onBrainPlanWriteApproved: this.host.onBrainPlanWriteApproved,
          readOnlyStage: this.host.readOnlyStage,
          roleReadOnly: this.host.roleReadOnly,
          allowStrictReadOnlyLocalReads: this.allowStrictReadOnlyLocalReads,
          allowedExactReadFiles: activeRun ? confirmedAgySkillFiles(activeRun) : undefined,
          planModeStage: this.host.planModeStage,
          permissionMode: this.host.permissionMode,
          permissionWait,
          getActiveCount: () => this.activePermissionRequests,
          adjustActiveCount: (delta) => {
            this.activePermissionRequests += delta
          },
          interactionControllers: this.interactionControllers,
          isExecutionStillOwned,
          isRootActive: () => this.host.mcpServer.isRootActive() && !this.host.isReplayingHistory(),
          isHistoricalToolCall,
          onExecutionOwnershipConfirmed: tryAcceptCurrentRootTurn,
          registerInteraction,
          unregisterInteraction,
          onRequestTurnCancel: this.host.onRequestTurnCancel,
          pushEvent: this.host.pushPendingEvent,
          signal: this.host.signal,
        })
        .catch(() => undefined)
      return true
    }

    if (!elicitRequestInvalid && !elicitationPayloadValid) {
      void connection
        .respondError(
          rpcId,
          elicitationParseErrorMessage ?? 'Unsupported Antigravity elicitation schema.',
          -32_602,
        )
        .catch(() => undefined)
      return true
    }

    this.host.runtime.projector
      .handleElicitationRequest({
        connection,
        validated,
        rpcId,
        params: reqParams,
        paramsObjectValid,
        unscopedDuringForeignTurn: unscopedForeign,
        preParsedRequest: preParsedElicitationRequest,
        input: this.host.input,
        activeRun,
        askOnlyStage: this.host.askOnlyStage,
        readOnlyNonInteractive: this.host.readOnlyNonInteractive,
        permissionWait,
        interactionControllers: this.interactionControllers,
        isExecutionStillOwned,
        registerInteraction,
        unregisterInteraction,
        pushEvent: this.host.pushPendingEvent,
        signal: this.host.signal,
      })
      .catch(() => undefined)
    return true
  }
}
