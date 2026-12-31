import type {
  DocumentSymbol,
  Hover,
  Location,
  LocationLink,
  SymbolInformation,
} from 'vscode-languageserver-protocol/node'

import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  codeRangeSchema,
  codeSymbolItemSchema,
  type CodeSymbolItem,
  type CodeTarget,
  type QueryCodeLocationsInput,
  type ReadCodeHoverInput,
  type ReadCodeSymbolsInput,
} from '@pact/contracts'

import type { ExternalTargetGrants, GrantOwner } from './external-target-grants'
import type { LanguageServerInstance } from './language-server-instance'

import { BoundedItems } from './limits'

export type Query = QueryCodeLocationsInput | ReadCodeHoverInput | ReadCodeSymbolsInput
export function method(input: Query) {
  if (!('kind' in input)) return 'textDocument/hover'
  if (input.kind === 'workspace') return 'workspace/symbol'
  if (input.kind === 'document') return 'textDocument/documentSymbol'
  return 'textDocument/' + input.kind
}
export function supported(server: LanguageServerInstance, input: Query) {
  const key = method(input).split('/')[1]
  const capability = (key === 'symbol' ? 'workspaceSymbol' : key) + 'Provider'
  return Object.entries(server.capabilities).some(
    ([keyName, value]) => keyName === capability && !!value,
  )
}

function workspacePattern(server: LanguageServerInstance) {
  const variants = new Set<string>()
  for (const root of [server.scope.cwd, server.scope.repoRoot]) {
    const normalized = root.replaceAll('\\', '/')
    const uri = pathToFileURL(root).href
    for (const path of [
      root,
      normalized,
      uri,
      uri.replace(/^file:\/\/\/([a-z]):/iu, 'file:///$1%3A'),
    ]) {
      variants.add(path)
      variants.add(encodeURIComponent(path))
    }
    variants.add(encodeURI(normalized))
    variants.add('file://' + (normalized.startsWith('/') ? '' : '/') + normalized)
  }
  const pattern = [...variants]
    .toSorted((a, b) => b.length - a.length)
    .map((path) => path.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'))
    .join('|')
  // An encoded delimiter ends in a word character, but an encoded slash is still part of a path.
  const left = String.raw`(?:(?<![\w./\\%-])|(?<=%(?:2[026789cC]|3[aAdDfF]|5[bB]|7[bB])))`
  const right = String.raw`(?=[/\\'"()\s]|%2[fF]|%5[cC]|$)`
  const tail = String.raw`((?:%2[fF]|%5[cC])(?:[^\s'"()<>[\]{},;&?%]|%(?!2[026789bBcC]|3[a-fA-F]|5[bBdD]|7[b-dB-D]))*)?`
  return new RegExp(
    left + '(?:' + pattern + ')' + right + tail,
    process.platform === 'win32' ? 'giu' : 'gu',
  )
}

function stripEmptyFences(lines: string[]) {
  const kept: string[] = []
  let opening = -1
  for (const line of lines) {
    if (opening < 0 && line.startsWith('```')) opening = kept.length
    else if (opening >= 0 && line.trimEnd() === '```') {
      const empty = kept.slice(opening + 1).every((part) => !part.trim())
      if (empty) kept.length = opening
      opening = -1
      if (empty) continue
    }
    kept.push(line)
  }
  return kept.join('\n').trim()
}

function redacted(text: string, server: LanguageServerInstance) {
  for (const token of server.launch.privateValues) if (text.includes(token)) return ''
  const paths = [server.scope.cwd, server.scope.repoRoot, server.launch.executablePath, homedir()]
  const host =
    /(?:\bfile\s*:|\b[a-z]:[\\/]|\\\\|%2f|%5c|~[\\/]|(?:^|[^\w./-]|%(?:2[026789c]|3[a-f]|5b|7b))\/(?:Users|home|var|tmp|private|etc|opt|usr|Volumes|Library|Applications|System|root|proc|sys)\/)/iu
  const lines = text
    .replace(
      workspacePattern(server),
      (_, tail: string = '') => '<workspace>' + tail.replace(/%2f|%5c/giu, '/'),
    )
    .split(/\r?\n/u)
    .filter((line) => !host.test(line) && !paths.some((path) => line.includes(path)))
  return stripEmptyFences(lines)
}
export async function hover(
  server: LanguageServerInstance,
  input: ReadCodeHoverInput,
  remote: boolean,
  signal: AbortSignal,
) {
  const uri = pathToFileURL(join(server.scope.cwd, input.relativePath)).href
  const value = await server.request<Hover | null>(
    'textDocument/hover',
    { textDocument: { uri }, position: input.position },
    signal,
  )
  if (!value?.contents) return null
  const parts = Array.isArray(value.contents) ? value.contents : [value.contents]
  let markdown = parts
    .slice(0, 256)
    .map((part) => (typeof part === 'string' ? part : part?.value))
    .filter((v) => typeof v === 'string')
    .join('\n\n')
    .slice(0, 65536)
  if (remote) {
    markdown = redacted(markdown, server).slice(0, 65536)
    if (!markdown) return null
  }
  const range = codeRangeSchema.safeParse(value.range)
  return {
    markdown,
    ...(range.success ? { range: range.data } : {}),
  }
}

export class CodeResults {
  readonly locations = new BoundedItems<CodeTarget>()
  readonly symbols = new BoundedItems<CodeSymbolItem>()
  private readonly seen = new Set<string>()
  constructor(
    private readonly grants: ExternalTargetGrants,
    private readonly owner: Omit<GrantOwner, 'serverGeneration'>,
    private readonly remote: boolean,
  ) {}

  async collect(server: LanguageServerInstance, input: Query, signal: AbortSignal) {
    const owner = { ...this.owner, serverGeneration: server.generation }
    const stop = AbortSignal.any([signal, server.lifetime.signal])
    const uri = input.relativePath
      ? pathToFileURL(join(server.scope.cwd, input.relativePath)).href
      : ''
    const params =
      'kind' in input && input.kind === 'workspace'
        ? { query: input.query ?? '' }
        : {
            textDocument: { uri },
            ...('position' in input ? { position: input.position } : {}),
            ...('kind' in input && input.kind === 'references'
              ? { context: { includeDeclaration: input.includeDeclaration ?? true } }
              : {}),
          }
    type Row = DocumentSymbol | SymbolInformation | Location | LocationLink
    const response = await server.request<Row | Row[] | null>(method(input), params, signal)
    const rows = Array.isArray(response) ? response : response ? [response] : []
    const symbolQuery = 'kind' in input && (input.kind === 'workspace' || input.kind === 'document')
    const list = symbolQuery ? this.symbols : this.locations
    const stack = [{ iter: rows.values(), containerName: undefined as string | undefined }]
    let inspected = 0
    while (stack.length) {
      stop.throwIfAborted()
      const frame = stack.at(-1)!
      const next = frame.iter.next()
      if (next.done) {
        stack.pop()
        continue
      }
      if (++inspected > 2000 || stack.length > 64) {
        list.partialReason = 'resource_limit'
        break
      }
      const row = next.value
      if (!row || typeof row !== 'object') continue
      const symbol = 'name' in row ? row : undefined
      if (!!symbol !== symbolQuery) continue
      if ('children' in row && Array.isArray(row.children))
        stack.push({ iter: row.children.values(), containerName: row.name })
      const location = 'location' in row ? row.location : row
      if (!location || typeof location !== 'object') continue
      const link = 'targetUri' in location
      const file = link ? location.targetUri : 'uri' in location ? location.uri : uri
      const range = link ? location.targetRange : location.range
      const selection = link
        ? location.targetSelectionRange
        : 'selectionRange' in location
          ? location.selectionRange
          : range
      // oxlint-disable-next-line no-await-in-loop -- Stop classifying and minting grants as soon as the shared cap is reached.
      const target = await this.grants
        .classify(server.scope, server.launch, owner, file, range, selection, stop)
        .catch((error) => {
          if (error instanceof RangeError) list.partialReason = 'resource_limit'
          return undefined
        })
      stop.throwIfAborted()
      if (list.partialReason) break
      if (!target) continue
      const key = JSON.stringify([
        target.kind === 'workspace' ? target.relativePath : target.targetId,
        target.selectionRange,
        symbol?.name,
      ])
      if (this.seen.has(key)) continue
      this.seen.add(key)
      if (symbol) {
        const parent = 'containerName' in symbol ? symbol.containerName : frame.containerName
        const containerName =
          this.remote && typeof parent === 'string' ? redacted(parent, server) : parent
        const parsed = codeSymbolItemSchema.safeParse({
          name:
            this.remote && typeof symbol.name === 'string'
              ? redacted(symbol.name, server)
              : symbol.name,
          ...(containerName ? { containerName } : {}),
          kind: symbol.kind,
          target,
        })
        if (parsed.success && !this.symbols.add(parsed.data)) break
      } else if (!this.locations.add(target)) break
    }
  }
}
