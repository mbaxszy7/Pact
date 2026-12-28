import { constants } from 'node:fs'
import { lstat, open, opendir, realpath } from 'node:fs/promises'
import { join, posix } from 'node:path'

import {
  CODE_REVIEW_MAX_SYMBOL_CANDIDATES,
  CODE_REVIEW_SYMBOL_SEARCH_MAX_BYTES,
  CODE_REVIEW_SYMBOL_SEARCH_TIMEOUT_MS,
  workspaceSymbolDefinitionCandidateSchema,
  workspaceSymbolDefinitionsInputSchema,
  workspaceSymbolDefinitionsResultSchema,
  type WorkspaceSymbolDefinitionCandidate,
  type WorkspaceSymbolDefinitionKind,
  type WorkspaceSymbolDefinitionsInput,
  type WorkspaceSymbolDefinitionsResult,
} from '@pact/contracts'

import {
  isEnoentOrEnotdir,
  validateRemoteScopedRelativePath,
  verifyGitWorktreeRoot,
} from '../workspace-changes/git-checkpoint-store'
import {
  readRepoDriverDisableArgs,
  streamWorkspaceGitFiles,
  WorkspaceGitCommandError,
  workspaceGitBuffer,
} from '../workspace-changes/workspace-git'

const MAX_CONCURRENT_SYMBOL_SCANS = 2
const activeSearchesByOwner = new Map<string, AbortController>()
let activeScanCount = 0

const SOURCE_SUFFIXES = (
  'ts tsx mts cts js jsx mjs cjs py go rs java kt kts swift rb php c cc cpp cxx h hpp hxx ' +
  'cs dart scala lua ex exs vue svelte astro sql proto graphql gql'
).split(' ')
const SOURCE_EXTENSION = new RegExp('\\.(?:' + SOURCE_SUFFIXES.join('|') + ')$', 'iu')
const MAX_DECLARATION_CHARS = 4096
const SKIP_DIRS = new Set(
  (
    '.git node_modules dist out build coverage .next .nuxt .turbo target __pycache__ ' +
    '.venv venv vendor .cache'
  ).split(' '),
)
const CALL_KEYWORD =
  /^(?:if|for|while|switch|catch|return|await|throw|new|delete|typeof|sizeof|yield|super|this|import|require|assert|else|case)\b/u
const METHOD_MODIFIERS = new Set(
  'public private protected static readonly override abstract async get set final virtual'.split(
    ' ',
  ),
)
const KIND_PRIORITY: Readonly<Record<WorkspaceSymbolDefinitionKind, number>> = {
  function: 0,
  class: 1,
  interface: 2,
  type: 3,
  const: 4,
  method: 5,
  export: 6,
  definition: 7,
}

// Match declaration heads only. Parameter lists and bodies may continue on following lines.
function declarationKind(
  prefix: string,
  tail: string,
  memberIndent: boolean,
): WorkspaceSymbolDefinitionKind | null {
  const sql =
    /^create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(function|procedure|table|view|type)(?:\s+\w+\.)?$/iu.exec(
      prefix,
    )
  if (sql) return /^(?:function|procedure)$/iu.test(sql[1]!) ? 'function' : 'type'
  if (/^export\s+(?:type\s+)?\{[^}]*$/u.test(prefix)) return 'export'
  if (/^case\s+object$/u.test(prefix)) return 'class'
  if ((!prefix || /[{,]$/u.test(prefix)) && /^\??\s*:\s*(?:async\s*)?\(/u.test(tail))
    return 'method'
  if (/[=;{}]/u.test(prefix) || CALL_KEYWORD.test(prefix)) return null
  if (
    /(?:^|\s)(?:defp?|def\s+self\.|fn|macro_rules!|function(?:\s*[*&])?|function\s+[\w$]+[.:])$/u.test(
      prefix,
    )
  )
    return 'function'
  if (/(?:^|\s)func(?:\s*\([^)]*\))?$/u.test(prefix)) return 'function'
  if (/(?:^|\s)fun(?:\s*<[^>]*>)?(?:\s+[\w$.<>?]+\.)?$/u.test(prefix)) return 'function'
  if (/(?:^|\s)(?:class|struct|actor|object|defmodule|message)$/u.test(prefix)) return 'class'
  if (/(?:^|\s)(?:interface|trait|protocol|service)$/u.test(prefix)) return 'interface'
  if (/(?:^|\s)(?:type|enum|mod)$/u.test(prefix)) return 'type'
  if (/(?:^|\s)rpc$/u.test(prefix)) return 'method'
  const callable = /^(?:<[^>]*>\s*)?\(/u.test(tail)
  if (
    /(?:^|\s)(?:const|let|var|val|static(?:\s+mut)?)$/u.test(prefix) &&
    /^(?:$|[=:;,])/u.test(tail)
  ) {
    const rhs = /^(?::[^=]*)?=\s*(.*)$/u.exec(tail)?.[1] ?? ''
    if (
      /^(?:async\s+)?function\b/u.test(rhs) ||
      /^(?:async\s*)?(?:<[^>]*>\s*)?(?:[\w$]+|\([^)]*\)(?:\s*:[^=]*)?)\s*=>/u.test(rhs)
    )
      return 'function'
    return 'const'
  }
  if (!prefix && /^\?\s*\(/u.test(tail)) return 'interface'
  if (!callable) return null
  if (!prefix) {
    // A wrapped call and a bare member head can look identical on the first line.
    if (memberIndent && /^(?:<[^>]*>\s*)?\($/u.test(tail)) return 'definition'
    return /^(?:<[^>]*>\s*)?\([^()]*\)\s*(?:\{|:)/u.test(tail) ? 'method' : null
  }
  if (
    prefix.endsWith('.') ||
    /(?:->|&&|\s\?)$/u.test(prefix) ||
    !/^[\w$][\w$.\s<>,?[\]*&:]*$/u.test(prefix)
  )
    return null
  const words = prefix.split(/\s+/u)
  if (words.some((word) => CALL_KEYWORD.test(word))) return null
  if (words.every((word) => METHOD_MODIFIERS.has(word))) return 'method'
  if (prefix.endsWith('::')) return words.length > 1 ? 'method' : null
  if (
    /[:,]$/u.test(prefix) ||
    (/^(?:const|let|val|var|function|class|export|type|def|fn|func|fun)\b/u.test(prefix) &&
      words.length === 1)
  )
    return null
  return METHOD_MODIFIERS.has(words[0]!) ? 'method' : 'function'
}

export function classifySymbolDefinitionLine(
  lineText: string,
  symbol: string,
): { kind: WorkspaceSymbolDefinitionKind; column: number } | null {
  if (!symbol || CALL_KEYWORD.test(symbol) || !lineText.includes(symbol)) return null
  // Mask literals and comments without shifting Monaco's UTF-16 columns.
  const code = lineText
    .slice(0, MAX_DECLARATION_CHARS)
    .replace(
      /(?:\/\/|#|--).*|\/\*.*?(?:\*\/|$)|"(?:\\.|[^"\\])*"?|'(?:\\.|[^'\\])*'?|\x60(?:\\.|[^\x60\\])*\x60?/gu,
      (text) => ' '.repeat(text.length),
    )
  if (/^\s*\*\s/u.test(code)) return null
  const memberIndent = /^(?:\t| {2}| {4})\S/u.test(code)
  for (const match of code.matchAll(/[A-Za-z_$][\w$]*/gu)) {
    if (match[0] !== symbol) continue
    const prefix = code.slice(0, match.index).trim()
    const tail = code.slice(match.index + symbol.length).trim()
    const kind = declarationKind(prefix, tail, memberIndent)
    if (kind) return { kind, column: match.index + 1 }
  }
  return null
}

function resolveHints(request: WorkspaceSymbolDefinitionsInput) {
  const fromDir = posix.dirname(request.fromPath)
  const relative = new Set<string>()
  const packages = new Set<string>()
  for (const raw of request.importHints ?? []) {
    const hint = raw.trim().replaceAll('\\', '/')
    if (!hint || hint.startsWith('/') || hint.includes('\0') || hint.includes(':')) continue
    if (!hint.startsWith('.')) {
      packages.add(hint.replace(SOURCE_EXTENSION, ''))
      continue
    }
    const resolved = posix.join(fromDir, hint).replace(/\/$/u, '')
    if (!workspaceSymbolDefinitionsInputSchema.shape.fromPath.safeParse(resolved).success) continue
    const stem = resolved.replace(SOURCE_EXTENSION, '')
    if (workspaceSymbolDefinitionsInputSchema.shape.fromPath.safeParse(stem).success)
      relative.add(stem)
  }
  const matchesImportHints = (path: string) => {
    const stem = path.replace(SOURCE_EXTENSION, '')
    const module = stem.replace(/\/index$/u, '')
    if (relative.has(stem) || relative.has(module)) return true
    for (const hint of packages) {
      if (
        stem === hint ||
        module === hint ||
        stem.endsWith('/' + hint) ||
        module.endsWith('/' + hint)
      )
        return true
    }
    return false
  }
  return { fromPath: request.fromPath, fromDir, relative, matchesImportHints }
}

type Hints = ReturnType<typeof resolveHints>
type VisitLine = (path: string, line: number, text: string) => void

// Only normalized, project-relative literal paths reach Git. Never widen a retry to ".".
function narrowedPaths({ relative, fromDir }: Hints): string[] {
  const paths = new Set<string>()
  if (fromDir !== '.') paths.add(fromDir)
  let remaining = 16 * 1024 - Buffer.byteLength(fromDir)
  for (const stem of relative) {
    const dir = posix.dirname(stem)
    const targets = dir !== '.' ? [dir] : [stem, ...SOURCE_SUFFIXES.map((ext) => stem + '.' + ext)]
    for (const target of targets) {
      if (paths.has(target)) continue
      remaining -= Buffer.byteLength(target) + 1
      if (remaining < 0) return [...paths]
      paths.add(target)
    }
  }
  return [...paths]
}

const MAX_FILES = 2_000
const MAX_FILE_BYTES = 512 * 1024
const MAX_TOTAL_BYTES = 16 * 1024 * 1024

async function scanDirectory(
  root: string,
  hints: Hints,
  symbol: string,
  signal: AbortSignal,
  visit: VisitLine,
  remoteRestricted: boolean,
  gitPrefix?: string,
): Promise<boolean> {
  // Seed the BFS with the origin and import directories. Read matching modules first.
  const dirs = new Set<string>([hints.fromDir])
  for (const stem of hints.relative) {
    dirs.add(posix.dirname(stem))
    dirs.add(stem) // index module
  }
  const priorityDirs = dirs.size
  dirs.add('.')
  let remaining = MAX_TOTAL_BYTES
  let fileCount = 0
  let truncated = false
  const read = async (path: string): Promise<void> => {
    const absolute = join(root, path)
    try {
      signal.throwIfAborted()
      const named = await lstat(absolute, { bigint: true })
      if (!named.isFile() || (await realpath(absolute)) !== absolute) return
      signal.throwIfAborted()
      const fd = await open(
        absolute,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      )
      try {
        const st = await fd.stat({ bigint: true })
        if (
          !st.isFile() ||
          st.ino !== named.ino ||
          st.dev !== named.dev ||
          (await realpath(absolute)) !== absolute
        )
          return
        const size = Number(st.size)
        if (size > MAX_FILE_BYTES || size > remaining) {
          truncated = true
          return
        }
        signal.throwIfAborted()
        // Reserve bytes before yielding so concurrent reads share the same hard limit.
        remaining -= size
        const bytes = Buffer.allocUnsafe(size)
        const { bytesRead } = await fd.read(bytes, 0, size, 0)
        signal.throwIfAborted()
        if (bytesRead !== size) {
          truncated = true
          return
        }
        if (bytes.includes(0)) return
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
        if (!text.includes(symbol)) return
        let start = 0
        let line = 1
        for (const br of text.matchAll(/\r\n?|\n|$/gu)) {
          if ((line & 255) === 0) signal.throwIfAborted()
          const content = text.slice(start, br.index)
          if (content.includes(symbol)) visit(path, line, content)
          start = br.index + br[0].length
          line++
        }
      } finally {
        await fd.close()
      }
    } catch {
      truncated = true
    }
  }
  const batch: string[] = []
  const preferred: string[] = []
  const readBatch = async (files: string[]) => {
    for (let i = 0; i < files.length; i += 4) {
      if (signal.aborted || !remaining) return true
      // oxlint-disable-next-line no-await-in-loop -- Reserve at most four open files at once.
      await Promise.all(files.slice(i, i + 4).map(read))
    }
    return false
  }
  if (gitPrefix !== undefined) {
    // Remote Git searches must exclude sensitive files before reading their contents.
    // Keep Git's tracked/unignored selection, then reuse the bounded regular-file reader.
    let paths = 0
    let bytes = 0
    const maxPathBytes = 2 * 1024 * 1024
    const listed = await streamWorkspaceGitFiles(root, signal, 1_200, (path) => {
      if (++paths > 20_000) return false
      if (
        !SOURCE_EXTENSION.test(path) ||
        !validateRemoteScopedRelativePath(path, gitPrefix).ok ||
        !workspaceSymbolDefinitionCandidateSchema.shape.path.safeParse(path).success
      )
        return true
      const isPreferred =
        path === hints.fromPath ||
        hints.matchesImportHints(path) ||
        posix.dirname(path) === hints.fromDir
      const size = Buffer.byteLength(path)
      // Keep scanning after the ordinary batch fills: Git may list imports last.
      while (preferred.length + batch.length >= MAX_FILES || bytes + size > maxPathBytes) {
        truncated = true
        if (!isPreferred || !batch.length) return true
        bytes -= Buffer.byteLength(batch.pop()!)
      }
      bytes += size
      if (isPreferred) preferred.push(path)
      else batch.push(path)
      return preferred.length < MAX_FILES
    })
    if (listed.code !== 0) return true
    return (await readBatch(preferred.concat(batch))) || listed.stopped || truncated
  }
  const collect = async (dir: string, priority: boolean) => {
    if (remoteRestricted && dir !== '.' && !validateRemoteScopedRelativePath(dir, '').ok) return
    let absolute = root
    try {
      for (const part of dir === '.' ? [] : dir.split('/')) {
        signal.throwIfAborted()
        if (SKIP_DIRS.has(part.toLowerCase())) return
        absolute = join(absolute, part)
        // oxlint-disable-next-line no-await-in-loop -- Verify each parent before probing its child.
        const info = await lstat(absolute)
        if (info.isSymbolicLink() || !info.isDirectory()) return
      }
      if ((await realpath(absolute)) !== absolute) return
      signal.throwIfAborted()
      for await (const entry of await opendir(absolute)) {
        signal.throwIfAborted()
        if (entry.isSymbolicLink() || entry.name.includes('\\')) continue
        const path = dir === '.' ? entry.name : dir + '/' + entry.name
        if (remoteRestricted && !validateRemoteScopedRelativePath(path, '').ok) continue
        if (!workspaceSymbolDefinitionCandidateSchema.shape.path.safeParse(path).success) {
          truncated = true
          continue
        }
        if (entry.isDirectory()) {
          if (SKIP_DIRS.has(entry.name.toLowerCase())) continue
          if (dirs.size < MAX_FILES) dirs.add(path)
          else truncated = true
        } else if (
          entry.isFile() &&
          SOURCE_EXTENSION.test(path) &&
          !entry.name.startsWith('.env')
        ) {
          const imported = priority && hints.matchesImportHints(path)
          if (fileCount >= MAX_FILES) {
            truncated = true
            if (!priority || !hints.relative.size) break
            if (!imported || !batch.length) continue
            batch.pop()
          } else fileCount++
          if (imported) preferred.push(path)
          else batch.push(path)
        }
      }
    } catch (error) {
      // A relative hint may denote a file rather than an index directory.
      if (!isEnoentOrEnotdir(error)) truncated = true
    }
  }
  let visited = 0
  for (const dir of dirs) {
    if (signal.aborted || !remaining) return true
    visited++
    // oxlint-disable-next-line no-await-in-loop -- Keep a single open directory and traverse breadth first.
    await collect(dir, visited <= priorityDirs)
    if (visited < priorityDirs) continue
    const files = preferred.concat(batch)
    preferred.length = 0
    batch.length = 0
    // oxlint-disable-next-line no-await-in-loop -- Drain one directory before visiting the next.
    if (await readBatch(files)) return true
    if (fileCount >= MAX_FILES || remaining === 0) return true
  }
  return truncated
}

async function scanGit(
  root: string,
  symbol: string,
  hints: Hints,
  signal: AbortSignal,
  visit: VisitLine,
  remoteRestricted: boolean,
): Promise<boolean> {
  const verified = await verifyGitWorktreeRoot(root, signal, {
    allowSubdirectory: true,
    requireCanonicalMatch: true,
  })
  if (verified.scopeRoot !== root) throw new Error('The workspace root changed.')
  if (remoteRestricted) {
    return scanDirectory(root, hints, symbol, signal, visit, true, verified.repoPrefix)
  }
  const overrides = await readRepoDriverDisableArgs(verified.topLevel, signal)
  const runGrep = (paths: string[]) =>
    workspaceGitBuffer(
      [
        '--literal-pathspecs',
        ...overrides,
        'grep',
        '-z',
        '-n',
        '-I',
        '--no-column',
        '--no-heading',
        '--no-break',
        '--no-full-name',
        '--max-count=24',
        '--no-textconv',
        '--no-color',
        '--untracked',
        '--exclude-standard',
        '-F',
        '-w',
        '-e',
        symbol,
        '--',
        ...paths,
      ],
      root,
      signal,
      {
        trustRoot: verified.topLevel,
        maxOutputBytes: CODE_REVIEW_SYMBOL_SEARCH_MAX_BYTES,
        allowedExitCodes: [0, 1],
        timeoutMs: 1_200,
        priority: 'interactive',
      },
    )
  let truncated = false
  let result: Awaited<ReturnType<typeof runGrep>>
  try {
    result = await runGrep(['.'])
  } catch (error) {
    if (!(error instanceof WorkspaceGitCommandError && error.kind === 'output_budget_exceeded'))
      throw error
    truncated = true
    const paths = narrowedPaths(hints)
    if (!paths.length || (await realpath(root)) !== root) return true
    result = await runGrep(paths)
  }

  // grep -z -n emits path NUL line NUL text LF. A path may contain both ':' and LF.
  const output = result.stdout.toString('utf8')
  let cursor = 0
  let lastPath = ''
  let hits = 0
  while (cursor < output.length) {
    signal.throwIfAborted()
    const pathEnd = output.indexOf('\0', cursor)
    const numberEnd = pathEnd < 0 ? -1 : output.indexOf('\0', pathEnd + 1)
    const textEnd = numberEnd < 0 ? -1 : output.indexOf('\n', numberEnd + 1)
    if (textEnd < 0) return true
    const path = output.slice(cursor, pathEnd)
    const line = Number(output.slice(pathEnd + 1, numberEnd))
    const text = output.slice(numberEnd + 1, textEnd)
    cursor = textEnd + 1
    if (!Number.isSafeInteger(line) || line <= 0) continue
    if (!workspaceSymbolDefinitionsInputSchema.shape.fromPath.safeParse(path).success) continue
    if (path !== lastPath) {
      lastPath = path
      hits = 0
    }
    if (++hits === 24) truncated = true
    visit(path, line, text)
  }
  return truncated
}

export async function searchWorkspaceSymbolDefinitions(input: {
  request: WorkspaceSymbolDefinitionsInput
  callerKey?: string | undefined
  remoteRestricted?: boolean
  projectKind: 'git' | 'directory'
  effectiveCwd: string
  signal?: AbortSignal | undefined
}): Promise<WorkspaceSymbolDefinitionsResult> {
  const parsed = workspaceSymbolDefinitionsInputSchema.parse(input.request)
  const { sessionId, symbol, fromPath } = parsed
  const owner = `${input.callerKey ?? 'local'}:${sessionId}`
  const remoteRestricted = Boolean(input.remoteRestricted)
  activeSearchesByOwner.get(owner)?.abort()
  // An aborted scan still owns its slot until its outstanding I/O settles.
  if (activeScanCount >= MAX_CONCURRENT_SYMBOL_SCANS) {
    return { symbol, candidates: [], truncated: true, unsupportedReason: null }
  }
  const hints = resolveHints(parsed)
  const candidates: WorkspaceSymbolDefinitionCandidate[] = []
  let truncated = false
  const grepController = new AbortController()
  const signal = input.signal
    ? AbortSignal.any([input.signal, grepController.signal])
    : grepController.signal
  const deadline = performance.now() + CODE_REVIEW_SYMBOL_SEARCH_TIMEOUT_MS
  const timer = setTimeout(() => grepController.abort(), CODE_REVIEW_SYMBOL_SEARCH_TIMEOUT_MS)
  timer.unref?.()
  const compare = (a: WorkspaceSymbolDefinitionCandidate, b: WorkspaceSymbolDefinitionCandidate) =>
    Number(a.kind === 'definition') - Number(b.kind === 'definition') ||
    Number(b.sameFile) - Number(a.sameFile) ||
    Number(b.importMatch) - Number(a.importMatch) ||
    KIND_PRIORITY[a.kind] - KIND_PRIORITY[b.kind] ||
    Number(posix.dirname(b.path) === hints.fromDir) -
      Number(posix.dirname(a.path) === hints.fromDir) ||
    a.path.length - b.path.length ||
    a.path.localeCompare(b.path) ||
    a.line - b.line
  const visit: VisitLine = (path, line, text) => {
    if (performance.now() >= deadline) grepController.abort()
    signal.throwIfAborted()
    if (text.length > MAX_DECLARATION_CHARS) truncated = true
    const declaration = classifySymbolDefinitionLine(text, symbol)
    if (!declaration || candidates.some((c) => c.path === path && c.line === line)) return
    if (
      declaration.kind === 'definition' &&
      candidates.filter((c) => c.kind === 'definition').length >= 2
    ) {
      truncated = true
      return
    }
    candidates.push({
      ...declaration,
      path,
      line,
      preview: text.trim().slice(0, 240),
      sameFile: path === fromPath,
      importMatch: hints.matchesImportHints(path),
    })
    candidates.sort(compare)
    if (candidates.length > CODE_REVIEW_MAX_SYMBOL_CANDIDATES) {
      candidates.pop()
      truncated = true
    }
  }
  activeSearchesByOwner.set(owner, grepController)
  activeScanCount++
  try {
    signal.throwIfAborted()
    const root = await realpath(input.effectiveCwd)
    signal.throwIfAborted()
    if (root !== input.effectiveCwd) throw new Error('The workspace root was redirected.')
    const partial =
      input.projectKind === 'git'
        ? await scanGit(root, symbol, hints, signal, visit, remoteRestricted)
        : await scanDirectory(root, hints, symbol, signal, visit, remoteRestricted)
    truncated ||= partial || signal.aborted
  } catch {
    truncated = true
  } finally {
    clearTimeout(timer)
    activeScanCount--
    if (activeSearchesByOwner.get(owner) === grepController) {
      activeSearchesByOwner.delete(owner)
    }
  }
  return workspaceSymbolDefinitionsResultSchema.parse({
    symbol,
    candidates,
    truncated,
    unsupportedReason: null,
  })
}
