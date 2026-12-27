import { createHash } from 'node:crypto'

import {
  SKILL_ITEM_BYTES,
  UNIVERSAL_SKILL_MAX_DEPTH,
  UNIVERSAL_SKILL_MAX_FILES,
  UNIVERSAL_SKILL_MAX_FILE_BYTES,
  UNIVERSAL_SKILL_MAX_MARKDOWN_BYTES,
  UNIVERSAL_SKILL_MAX_TOTAL_BYTES,
  universalSkillNameSchema,
  type SkillCheckResult,
  type UniversalSkillStaticFinding,
} from '@pact/contracts'

export interface UniversalSkillFile {
  readonly path: string
  readonly content: Uint8Array | string
  readonly kind?: 'file' | 'symlink' | 'junction' | 'special'
}

export function isSkillPath(path: string): boolean {
  if (!path || path.length > 512) return false
  const parts = path.split('/')
  return (
    parts.length <= UNIVERSAL_SKILL_MAX_DEPTH &&
    parts.every(
      (part) =>
        part.length > 0 &&
        !/[. ]$/u.test(part) &&
        !/[\p{Cc}<>:"\\|?*]/u.test(part) &&
        !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu.test(part) &&
        !/^(?:\.env(?:\..*)?|\.git|\.ssh|\.aws|credentials)$/iu.test(part),
    )
  )
}

export function portableSkillPath(path: string): string {
  return path.normalize('NFC').toUpperCase().toLowerCase()
}

export function decodeSkillText(bytes: Uint8Array): string {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  if (/[^\t\n\r\P{Cc}]/u.test(text)) throw new Error('Binary Skill file.')
  return text
}

// Treat implicit parent directories and explicit tree entries identically on all hosts.
export function registerSkillPath(paths: Map<string, string>, path: string, directory = false) {
  const parts = path.split('/')
  for (let i = 1; i <= parts.length; i++) {
    const prefix = parts.slice(0, i).join('/')
    const key = portableSkillPath(prefix)
    const entry = i === parts.length && !directory ? prefix : prefix + '/'
    const prior = paths.get(key)
    if (prior && (prior !== entry || (i === parts.length && !directory))) return false
    paths.set(key, entry)
  }
  return true
}

function plainLine(value: string): string {
  const comment = value.search(/[ \t]#/u)
  return (comment < 0 ? value : value.slice(0, comment)).trim()
}

// Scan each physical line once. Only a quoted string ever reaches JSON.parse.
function quotedScalar(lines: string[], index: number, raw: string, multiline: boolean) {
  const quote = raw[0]!
  const parts: string[] = []
  let line = raw
  let start = 1
  while (true) {
    let escapedBreak = false
    for (let i = start; i < line.length; i++) {
      if (quote === '"' && line[i] === '\\') {
        if (++i === line.length) escapedBreak = true
        continue
      }
      if (line[i] !== quote) continue
      if (quote === "'" && line[i + 1] === quote) {
        i++
        continue
      }
      const tail = line.slice(i + 1).trimStart()
      if (tail && !tail.startsWith('#'))
        throw new Error('Unexpected text after quoted Skill metadata.')
      parts.push(line.slice(start, i))
      const text = parts.join('')
      const value: unknown =
        quote === "'" ? text.replaceAll("''", "'") : JSON.parse('"' + text + '"')
      if (typeof value !== 'string') throw new Error('Invalid quoted Skill metadata.')
      return { value, index }
    }
    const next = lines[index + 1]
    if (!multiline || next === undefined || (next && !next.startsWith(' ')))
      throw new Error('Unclosed quoted Skill metadata.')
    if (escapedBreak) parts.push(line.slice(start, -1))
    else parts.push(line.slice(start).trimEnd(), ' ')
    line = next.trimStart()
    index++
    start = 0
  }
}

/** Only two top-level scalar keys. No YAML object construction, tags or alias expansion. */
export function parseSkillFrontmatter(markdown: string): { name: string; description: string } {
  if (Buffer.byteLength(markdown) > UNIVERSAL_SKILL_MAX_MARKDOWN_BYTES)
    throw new Error('Skill markdown exceeds its byte limit.')
  const lines = markdown.replace(/^\uFEFF/u, '').split(/\r?\n/u)
  const metadata: { name?: string; description?: string } = {}
  let closed = false
  if (lines[0]?.trimEnd() !== '---') throw new Error('Missing Skill frontmatter.')
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    if (line.trimEnd() === '---' || line.trimEnd() === '...') {
      closed = true
      break
    }
    if (!line.trim() || line.trimStart().startsWith('#')) continue
    if (/^\s/u.test(line)) throw new Error('Unexpected indented Skill metadata.')
    const colon = line.indexOf(':')
    if (colon < 1) throw new Error('Invalid Skill metadata.')
    const key = line
      .slice(0, colon)
      .trimEnd()
      .replace(/^(['"])(name|description)\1$/u, '$2')
    if (key !== 'name' && key !== 'description') {
      // An indentless sequence belongs to the ignored mapping key.
      while (i + 1 < lines.length && /^(?:$|[\s#]|-(?:\s|$))/u.test(lines[i + 1]!)) i++
      continue
    }
    if (metadata[key] !== undefined) throw new Error('Duplicate Skill metadata.')
    let raw = line.slice(colon + 1).trim()
    // The first indented value still starts a scalar. Only subsequent plain
    // lines may contain leading punctuation as literal text.
    if (!raw || raw.startsWith('#')) {
      while (
        i + 1 < lines.length &&
        (!lines[i + 1]!.trim() || lines[i + 1]!.trimStart().startsWith('#'))
      )
        i++
      if (!lines[i + 1]?.startsWith(' ')) throw new Error('Missing Skill metadata value.')
      raw = lines[++i]!.trim()
    }
    const block = /^([|>])(?:[+-][1-9]?|[1-9][+-]?)?(?:[ \t]+#.*)?$/u.exec(raw)
    let value: string
    if (block) {
      const indicator = raw.slice(1, 3).match(/[1-9]/u)
      let indent = indicator ? Number(indicator[0]) : 0
      const parts: string[] = []
      while (i + 1 < lines.length && (!lines[i + 1] || lines[i + 1]!.startsWith(' '))) {
        const next = lines[++i]!
        if (!next.trim()) {
          parts.push('')
          continue
        }
        const spaces = next.length - next.trimStart().length
        indent ||= spaces
        if (spaces < indent) throw new Error('Invalid block indentation.')
        parts.push(next.slice(indent))
      }
      value = parts.join(block[1] === '>' ? ' ' : '\n').trim()
    } else if (raw.startsWith('"') || raw.startsWith("'")) {
      const quoted = quotedScalar(lines, i, raw, key === 'description')
      i = quoted.index
      value = quoted.value
    } else {
      if (/^[&*!{[|>#]/u.test(raw)) throw new Error('Unsupported Skill metadata.')
      const parts = [plainLine(raw)]
      while (lines[i + 1]?.startsWith(' ')) {
        const next = lines[++i]!.trim()
        if (!next || next.startsWith('#')) continue
        if (key !== 'description') throw new Error('Unexpected Skill metadata continuation.')
        parts.push(plainLine(next))
      }
      if (parts.some((part) => /^[-?:](?:\s|$)|:(?:\s|$)/u.test(part)))
        throw new Error('Expected a scalar Skill value.')
      value = parts.join(' ').trim()
      if (
        /^(?:~|null|true|false|[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?|0x[\da-f]+|0o[0-7]+)$/iu.test(
          value,
        )
      )
        throw new Error('Skill metadata must be a string.')
    }
    const checked = block && key === 'description' ? value.replaceAll('\n', '') : value
    if (/\p{Cc}/u.test(checked)) throw new Error('Control character in Skill metadata.')
    metadata[key] = value
  }
  if (!closed || !metadata.description?.trim() || metadata.description.length > 4096)
    throw new Error('Invalid Skill description or delimiter.')
  return {
    name: universalSkillNameSchema.parse(metadata.name),
    description: metadata.description,
  }
}

const checks = [
  ['download_execute', 'Downloads content directly into a shell.', /\b(?:curl|wget)\b/iu],
  ['eval', 'Evaluates a dynamic command.', /\beval(?:\s|\()/u],
  [
    'private_keys',
    'References the SSH configuration directory.',
    /(?:~|\$HOME|\$\{HOME\})\/\.ssh\b/u,
  ],
  [
    'cloud_credentials',
    'References the AWS configuration directory.',
    /(?:~|\$HOME|\$\{HOME\})\/\.aws\b/u,
  ],
  [
    'environment_dump',
    'May dump environment variables or credentials.',
    /(?:^|[\s;&|])(?:printenv|env|export\s+-p)(?=\s*(?:$|[;|>]))|\b(?:cat|type)\s+(?:\S*\/)?(?:\.env\b|credentials\b)|\b(?:echo|print)\s+["']?\$\{?\w*(?:TOKEN|SECRET|PASSWORD|API_KEY)\b/iu,
  ],
] as const

function scan(file: string, text: string, findings: UniversalSkillStaticFinding[]): void {
  // One finding per rule per file keeps repeated matches from displacing other facts.
  const found = new Set<string>()
  let start = 0
  for (let line = 1; start < text.length; line++) {
    const end = text.indexOf('\n', start)
    const value = text.slice(start, end < 0 ? text.length : end)
    for (const [code, message, pattern] of checks) {
      if (found.has(code) || !pattern.test(value)) continue
      if (
        code === 'download_execute' &&
        !/\|\s*(?:sudo\s+)?(?:\/bin\/)?(?:ba|z|da)?sh\b/iu.test(value)
      )
        continue
      findings.push({ severity: 'warning', code, message, file, line })
      found.add(code)
    }
    if (end < 0 || found.size === checks.length) break
    start = end + 1
  }
}

export function validateUniversalSkill(
  input: readonly UniversalSkillFile[],
  directoryName?: string,
): SkillCheckResult {
  const findings: UniversalSkillStaticFinding[] = []
  const files: string[] = []
  let hasScripts = false
  const invalid = (code: string, message: string): SkillCheckResult => ({
    valid: false,
    hasScripts,
    files,
    findings: [...findings, { severity: 'blocking', code, message }],
  })
  if (input.length > UNIVERSAL_SKILL_MAX_FILES)
    return invalid('file_count', 'Too many Skill files.')
  const paths = new Map<string, string>()
  const manifest: [string, number, string][] = []
  let total = 0
  let metadata: ReturnType<typeof parseSkillFrontmatter> | undefined
  for (const { path, content, kind } of input.toSorted((a, b) =>
    a.path < b.path ? -1 : a.path === b.path ? 0 : 1,
  )) {
    if (!isSkillPath(path) || (kind !== undefined && kind !== 'file'))
      return invalid('unsafe_path', 'Unsafe Skill path or file type.')
    if (!registerSkillPath(paths, path))
      return invalid('path_collision', 'Duplicate or conflicting Skill paths.')
    const size = typeof content === 'string' ? Buffer.byteLength(content) : content.byteLength
    total += size
    if (
      size > UNIVERSAL_SKILL_MAX_FILE_BYTES ||
      (path === 'SKILL.md' && size > UNIVERSAL_SKILL_MAX_MARKDOWN_BYTES) ||
      total > UNIVERSAL_SKILL_MAX_TOTAL_BYTES
    )
      return invalid('size', 'Skill exceeds its byte limit.')
    files.push(path)
    manifest.push([path, size, createHash('sha256').update(content).digest('hex')])
    const bytes = typeof content === 'string' ? Buffer.from(content) : content
    if (
      /^scripts\//iu.test(path) ||
      /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|ps1|cmd|bat|rb|pl)$/iu.test(path) ||
      (bytes[0] === 35 && bytes[1] === 33)
    )
      hasScripts = true
    let text: string
    try {
      text = decodeSkillText(bytes)
    } catch {
      if (path === 'SKILL.md') return invalid('encoding', 'SKILL.md must be UTF-8 text.')
      continue // Binary assets still participate in the approval hash.
    }
    if (path === 'SKILL.md') {
      try {
        metadata = parseSkillFrontmatter(text)
      } catch {
        return invalid('frontmatter', 'Invalid SKILL.md frontmatter.')
      }
      if (!isSkillPath(metadata.name)) return invalid('unsafe_path', 'Unsafe Skill directory name.')
      if (directoryName !== undefined && metadata.name !== directoryName)
        return invalid('name_mismatch', 'Skill name must match its directory.')
    }
    scan(path, text, findings)
  }
  if (!metadata) return invalid('missing_markdown', 'Missing SKILL.md.')
  if (hasScripts) findings.push({ severity: 'info', code: 'scripts', message: 'Contains scripts.' })
  const contentHash = createHash('sha256').update(JSON.stringify(manifest)).digest('hex')
  const projection = {
    origin: 'universal',
    id: contentHash,
    scope: 'project',
    ...metadata,
    enabled: true,
    approved: true,
    contentHash,
    hasScripts,
    files,
  }
  if (Buffer.byteLength(JSON.stringify(projection)) > SKILL_ITEM_BYTES)
    return invalid('metadata_size', 'Skill metadata exceeds the 8 KiB catalog limit.')
  return { valid: true, ...metadata, contentHash, hasScripts, files, findings }
}
