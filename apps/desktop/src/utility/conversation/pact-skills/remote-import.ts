import {
  UNIVERSAL_SKILL_MAX_DEPTH,
  UNIVERSAL_SKILL_MAX_FILES,
  UNIVERSAL_SKILL_MAX_FILE_BYTES,
  UNIVERSAL_SKILL_MAX_MARKDOWN_BYTES,
  UNIVERSAL_SKILL_MAX_TOTAL_BYTES,
  universalSkillNameSchema,
  type InspectRemoteSkillUrlInput,
} from '@pact/contracts'

import type { DiskFile } from './catalog'

import { SkillFailure, validated } from './skill-import'
import { isSkillPath, registerSkillPath } from './validator'

const TREE_BYTES = 4 * 1024 * 1024
const BLOB_BYTES = 1024 * 1024
const SHA = /^[a-f0-9]{40}$/u
const treeTooLarge =
  'Repository tree is too large for API import. Clone it locally and use Local Folder import.'
const invalidUrl = 'Use an HTTPS GitHub Skill folder, SKILL.md, repository, or skills.sh Skill URL.'

function invalid(message: string): never {
  throw new SkillFailure('VALIDATION', message)
}

function checkRef(ref: unknown) {
  if (
    typeof ref !== 'string' ||
    ref.length > 512 ||
    ref.includes('..') ||
    ref
      .split('/')
      .some(
        (part) =>
          !/^(?!-)[A-Za-z0-9_+.-]+$/u.test(part) ||
          part.startsWith('.') ||
          part.endsWith('.') ||
          part.endsWith('.lock'),
      )
  )
    invalid('Invalid GitHub reference.')
  return ref
}

export function parseRemoteSkillUrl(url: string) {
  // Inspect raw components first. URL normalization would silently remove dot segments.
  const match = /^https:\/\/(github\.com|skills\.sh)\/([^\s\\?#]+)$/u.exec(url.trim())
  if (!match || url.length > 2048) invalid(invalidUrl)
  const [owner, repository, ...parts] = match[2]!.replace(/\/$/u, '').split('/')
  if (
    !owner ||
    owner.length > 39 ||
    !/^[A-Za-z0-9-]+$/u.test(owner) ||
    owner.startsWith('-') ||
    owner.endsWith('-') ||
    owner.includes('--') ||
    !repository ||
    !/^[A-Za-z0-9_.-]{1,100}$/u.test(repository) ||
    repository === '.' ||
    repository === '..'
  )
    invalid(invalidUrl)
  const repo = owner + '/' + repository
  if (match[1] === 'skills.sh') {
    const name = universalSkillNameSchema.safeParse(parts[0])
    if (parts.length !== 1 || !name.success) invalid(invalidUrl)
    return {
      kind: 'skills_sh' as const,
      repo,
      ref: undefined,
      folders: ['skills/' + name.data, '.agents/skills/' + name.data, name.data],
    }
  }
  if (!parts.length) return { kind: 'github' as const, repo, ref: undefined, folders: [''] }
  const [view, ref, ...path] = parts
  if (view !== 'tree' && view !== 'blob') invalid(invalidUrl)
  if (view === 'blob' && path.pop() !== 'SKILL.md') invalid(invalidUrl)
  if (view === 'tree' && !path.length) invalid(invalidUrl)
  const folder = path
    .map((part) => {
      let decoded: string
      try {
        decoded = decodeURIComponent(part)
      } catch {
        invalid(invalidUrl)
      }
      if (!isSkillPath(decoded) || /[/%#?]/u.test(decoded)) invalid(invalidUrl)
      return decoded
    })
    .join('/')
  return { kind: 'github' as const, repo, ref: checkRef(ref), folders: [folder] }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readJson(response: Response, limit: number, signal: AbortSignal) {
  if (!response.body) invalid('GitHub returned an empty response.')
  const reader = response.body.getReader()
  const tooLarge =
    limit === TREE_BYTES ? treeTooLarge : 'GitHub response exceeds the import size limit.'
  const abort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    if (Number(response.headers.get('content-length')) > limit) invalid(tooLarge)
    const bytes = Buffer.allocUnsafe(limit)
    let length = 0
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- Enforce the limit before reading the next chunk.
      const chunk = await reader.read()
      signal.throwIfAborted()
      if (chunk.done) break
      if (chunk.value.byteLength > limit - length) invalid(tooLarge)
      bytes.set(chunk.value, length)
      length += chunk.value.byteLength
    }
    const data: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)),
    )
    if (!isObject(data)) invalid('Invalid GitHub response.')
    return data
  } finally {
    signal.removeEventListener('abort', abort)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

async function github(
  fetchImpl: typeof fetch,
  repo: string,
  path: string,
  signal: AbortSignal,
  limit = BLOB_BYTES,
) {
  signal.throwIfAborted()
  const response = await fetchImpl('https://api.github.com/repos/' + repo + path, {
    method: 'GET',
    credentials: 'omit',
    redirect: 'error',
    signal,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'Pact-Desktop',
    },
  })
  if (response.status !== 200 || response.redirected) {
    await response.body?.cancel().catch(() => undefined)
    if (response.redirected || (response.status >= 300 && response.status < 400))
      invalid('GitHub redirects are not allowed.')
    if (response.status === 404)
      throw new SkillFailure('NOT_FOUND', 'GitHub repository, reference or file not found.')
    if (response.status === 403 || response.status === 429)
      throw new SkillFailure(
        'RATE_LIMITED',
        'GitHub denied or rate-limited this request. Try again later.',
      )
    throw new SkillFailure('RUNTIME_UNAVAILABLE', 'GitHub is unavailable. Try again later.')
  }
  return readJson(response, limit, signal)
}

interface BlobEntry {
  path: string
  sha: string
  size: number
}

function selectPackage(data: Record<string, unknown>, folders: string[]) {
  if (data.truncated === true) invalid(treeTooLarge)
  if (data.truncated !== false || !Array.isArray(data.tree))
    invalid('Invalid GitHub tree response.')
  const entries: unknown[] = data.tree
  const folder = folders.find((candidate) =>
    entries.some(
      (entry) => isObject(entry) && entry.path === (candidate ? candidate + '/' : '') + 'SKILL.md',
    ),
  )
  if (folder === undefined)
    invalid(
      'No SKILL.md at the selected root. Paste a specific GitHub Skill folder or skills.sh URL.',
    )
  const prefix = folder ? folder + '/' : ''
  const files: BlobEntry[] = []
  const paths = new Map<string, string>()
  const explicit = new Set<string>()
  let total = 0
  for (const entry of entries) {
    if (!isObject(entry) || typeof entry.path !== 'string' || !entry.path)
      invalid('Invalid GitHub tree entry.')
    const { path, mode, type, sha, size } = entry
    const directory = mode === '040000' && type === 'tree'
    if (!path.startsWith(prefix)) {
      if (prefix.startsWith(path + '/') && !directory)
        invalid('The Skill folder is not a regular directory.')
      continue
    }
    const relative = path.slice(prefix.length)
    if (
      !isSkillPath(relative) ||
      explicit.has(relative) ||
      !registerSkillPath(paths, relative, directory) ||
      paths.size > UNIVERSAL_SKILL_MAX_FILES * UNIVERSAL_SKILL_MAX_DEPTH
    )
      invalid('Unsafe, conflicting or excessive Skill paths.')
    explicit.add(relative)
    if (directory) continue
    if (type !== 'blob' || (mode !== '100644' && mode !== '100755'))
      invalid('Skill trees cannot contain symlinks, submodules or special files.')
    if (
      typeof sha !== 'string' ||
      !SHA.test(sha) ||
      typeof size !== 'number' ||
      !Number.isSafeInteger(size) ||
      size < 0
    )
      invalid('Invalid GitHub blob metadata.')
    total += size
    if (
      files.length >= UNIVERSAL_SKILL_MAX_FILES ||
      size > UNIVERSAL_SKILL_MAX_FILE_BYTES ||
      (relative === 'SKILL.md' && size > UNIVERSAL_SKILL_MAX_MARKDOWN_BYTES) ||
      total > UNIVERSAL_SKILL_MAX_TOTAL_BYTES
    )
      invalid('Skill exceeds the import file count or byte limits.')
    files.push({ path: relative, sha, size })
  }
  if (!files.some((file) => file.path === 'SKILL.md')) invalid('A regular SKILL.md is required.')
  return { files, name: folder ? folder.split('/').at(-1) : undefined }
}

function decodeBlob(data: Record<string, unknown>, entry: BlobEntry) {
  if (
    data.encoding !== 'base64' ||
    typeof data.content !== 'string' ||
    (data.sha !== undefined && data.sha !== entry.sha) ||
    (data.size !== undefined && data.size !== entry.size)
  )
    invalid('GitHub blob metadata does not match the pinned tree.')
  const encoded = data.content.replaceAll(/[\r\n]/gu, '')
  if (encoded.length !== 4 * Math.ceil(entry.size / 3))
    invalid('GitHub blob size does not match the pinned tree.')
  const content = Buffer.from(encoded, 'base64')
  if (content.byteLength !== entry.size || content.toString('base64') !== encoded)
    invalid('Invalid GitHub blob encoding or size.')
  return content
}

export async function downloadRemoteSkill(
  input: InspectRemoteSkillUrlInput,
  caller: AbortSignal,
  fetchImpl: typeof fetch = fetch,
) {
  const { repo, ref, folders, kind } = parseRemoteSkillUrl(input.url)
  const signal = AbortSignal.any([caller, AbortSignal.timeout(30000)])
  const cancel = new AbortController()
  const io = AbortSignal.any([signal, cancel.signal])
  const get = (path: string, limit?: number) => github(fetchImpl, repo, path, io, limit)
  try {
    const revision = ref ?? checkRef((await get('')).default_branch)
    const commit = (await get('/commits/' + encodeURIComponent(revision))).sha
    if (typeof commit !== 'string' || !SHA.test(commit))
      invalid('GitHub did not return a valid commit SHA.')
    const tree = await get('/git/trees/' + commit + '?recursive=1', TREE_BYTES)
    const { files, name } = selectPackage(tree, folders)
    const downloaded: DiskFile[] = []
    const updatedAt = new Date().toISOString()
    let next = 0
    const worker = async () => {
      try {
        while (next < files.length) {
          io.throwIfAborted()
          const index = next++
          const entry = files[index]!
          // oxlint-disable-next-line no-await-in-loop -- At most three requests, with one blob per worker.
          const blob = await get('/git/blobs/' + entry.sha)
          // Exact byte equality to preflight sizes also enforces the aggregate limit.
          downloaded[index] = { path: entry.path, content: decodeBlob(blob, entry), updatedAt }
        }
      } catch (error) {
        cancel.abort(error)
      }
    }
    await Promise.all(Array.from({ length: Math.min(files.length, 3) }, worker))
    io.throwIfAborted()
    return validated(downloaded, name, input.targetScope, { kind, repo, commit })
  } catch (error) {
    if (
      signal.aborted ||
      (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
    )
      throw new SkillFailure('TIMEOUT', 'GitHub Skill import cancelled or timed out.')
    if (error instanceof SkillFailure) throw error
    if (error instanceof SyntaxError) invalid('Invalid GitHub JSON response.')
    throw new SkillFailure('RUNTIME_UNAVAILABLE', 'Unable to retrieve the Skill from GitHub.')
  }
}
