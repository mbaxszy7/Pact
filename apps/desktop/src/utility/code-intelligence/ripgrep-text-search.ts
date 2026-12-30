import { join } from 'node:path'

import type {
  SearchWorkspaceTextInput,
  SearchWorkspaceTextResult,
  WorkspaceTextSearchHit,
} from '@pact/contracts'

import { isRemoteSensitivePath, searchWorkspaceTextInputSchema } from '@pact/contracts'

import { OwnedProcessGroup } from '../owned-process-group'
import { resolveBundledResources } from './bundled-resources'
import { BoundedItems, deadline, until } from './limits'
import { scopedRelative, type WorkspaceScope } from './workspace-scope'

// Mirror path-guards before rg opens files, then enforce the shared policy on each hit.
// Type exclusions apply only to file basenames. Negative globs also prune directories.
const excludedFiles = [
  '.env*',
  '.git-credentials',
  'id_{rsa,dsa,ecdsa,ed25519}',
  'id_{rsa,dsa,ecdsa,ed25519}.pub',
  'credentials',
  'credentials.json',
  'auth.json',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.dockercfg',
  'shadow',
  'master.passwd',
  'sudoers',
  '*.{pem,key,p12,pfx,jks,keystore}',
].flatMap((pattern) => [
  '--type-add',
  'sensitive:' + pattern.replace(/[a-z]/gu, (c) => '[' + c + c.toUpperCase() + ']'),
])
const exclusions = [
  '**/.git/**',
  '**/.{ssh,aws,gnupg,kube,docker}/**',
  '**/etc/{passwd*,shadow*,master.passwd*,sudoers*}',
  '**/etc/ssh/**',
  '**/etc/ssl/private/**',
  '**/windows/system32/config/**',
  '/proc/**',
  '/sys/**',
]
const scopeApplied = {
  maxFileBytes: 1024 * 1024,
  respectIgnoreFiles: true,
  excludedSensitiveFiles: true,
}
const maxLine = 8 * 1024 * 1024

function matches(json: string, scope: WorkspaceScope, hits: BoundedItems<WorkspaceTextSearchHit>) {
  const msg = JSON.parse(json)
  if (msg.type !== 'match') return
  const { path, lines, line_number: lineNumber, submatches } = msg.data
  if (
    typeof path.text !== 'string' ||
    typeof lines.text !== 'string' ||
    !Number.isSafeInteger(lineNumber) ||
    lineNumber < 1
  )
    return
  const raw = path.text.replace(/^\.[/\\]/u, '')
  const relativePath = scopedRelative(scope, join(scope.cwd, raw))
  if (!relativePath || isRemoteSensitivePath(raw) || raw.replaceAll('\\', '/') !== relativePath)
    return
  const bytes = Buffer.from(lines.text, 'utf8')
  const line = lineNumber - 1
  const bom = line === 0 && lines.text.startsWith('\uFEFF')
  const preview = bom ? lines.text.slice(1) : lines.text
  let offset = bom ? 3 : 0,
    character = 0
  for (const { start, end } of submatches) {
    if (start < offset || end > bytes.length || end <= start) continue
    character += bytes.toString('utf8', offset, start).length
    const to = character + bytes.toString('utf8', start, end).length
    const previewLine = preview
      .slice(Math.max(0, character - 160), Math.max(0, character - 160) + 1024)
      .replace(/[\r\n]+$/u, '')
    if (
      !hits.add({
        relativePath,
        range: { start: { line, character }, end: { line, character: to } },
        previewLine,
      })
    )
      break
    offset = end
    character = to
  }
}

export class RipgrepTextSearch {
  private current: AbortController | undefined
  private readonly draining = new Set<Promise<void>>()
  private group: OwnedProcessGroup | undefined
  async search(
    scope: WorkspaceScope,
    input: SearchWorkspaceTextInput,
    signal: AbortSignal,
    deadlineAt = Date.now() + 8000,
  ): Promise<SearchWorkspaceTextResult> {
    searchWorkspaceTextInputSchema.parse(input)
    this.current?.abort()
    const cancel = (this.current = new AbortController())
    const limit = deadline(deadlineAt - 10)
    const stop = AbortSignal.any([signal, cancel.signal, limit])
    const hits = new BoundedItems<WorkspaceTextSearchHit>()
    let incomplete = false
    const previous = this.group?.whenReleased() ?? Promise.resolve()
    const work = async () => {
      await until(previous, stop)
      await scope.assertPresent()
      const { executablePath } = await resolveBundledResources('rg')
      stop.throwIfAborted()
      const args = [
        '--no-config',
        '--json',
        '--fixed-strings',
        '--no-follow',
        '--no-mmap',
        '--no-ignore-parent',
        '--no-ignore-global',
        '--no-ignore-exclude',
        '--no-require-git',
        '--encoding',
        'none',
        '--threads',
        '2',
        '--max-filesize',
        '1M',
        input.caseSensitive ? '-s' : '-i',
        ...(input.wholeWord ? ['-w'] : []),
        ...excludedFiles,
        '--type-not',
        'sensitive',
        ...exclusions.flatMap((pattern) => ['--iglob', '!' + pattern]),
        '--file',
        '-',
        '--',
        '.',
      ]
      const group = (this.group = new OwnedProcessGroup({ ephemeral: true }))
      let exited: Promise<unknown> = Promise.resolve()
      const close = () => {
        // A short-lived child can exit after a failed birth observation.
        void group.close(Date.now() + 4000).catch(async () => {
          await exited
          return group.settledAfterCloseTimeout()
        })
      }
      stop.addEventListener('abort', close, { once: true })
      try {
        const child = group.spawn(executablePath, args, {
          cwd: scope.cwd,
          env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
        })
        const exit = new Promise<number | null>((resolve) => {
          child.once('error', () => resolve(null))
          child.once('close', (code) => resolve(code))
        })
        exited = exit
        child.stderr.resume()
        child.stdin.on('error', close)
        child.stdin.end(input.query + '\n')
        let chunks: Buffer[] = []
        let size = 0
        outer: for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
          stop.throwIfAborted()
          for (let from = 0; from < chunk.length;) {
            const newline = chunk.indexOf(10, from)
            const part = chunk.subarray(from, newline < 0 ? chunk.length : newline)
            if ((size += part.length) > maxLine) {
              hits.partialReason = 'resource_limit'
              break outer
            }
            chunks.push(part)
            if (newline < 0) break
            matches(Buffer.concat(chunks, size).toString('utf8'), scope, hits)
            chunks = []
            size = 0
            if (hits.partialReason) break outer
            from = newline + 1
          }
        }
        if (!hits.partialReason) {
          const code = await exit
          incomplete = code === 2 && hits.items.length > 0
          if ((code !== 0 && code !== 1 && !incomplete) || size)
            throw new Error('Workspace text search failed')
        }
      } finally {
        stop.removeEventListener('abort', close)
        close()
        await group.whenReleased()
        if (this.group === group) this.group = undefined
      }
    }
    const task = work()
    this.draining.add(task)
    void task.finally(() => this.draining.delete(task)).catch(() => undefined)
    try {
      await until(task, stop)
    } catch (error) {
      if (!limit.aborted || signal.aborted || cancel.signal.aborted) throw error
      hits.partialReason ??= 'deadline'
    } finally {
      if (this.current === cancel) this.current = undefined
    }
    const summary = hits.summary
    return {
      hits: hits.items,
      ...summary,
      truncated: incomplete || summary.truncated,
      scopeApplied,
    }
  }
  async dispose(at: number) {
    void this.group?.close(at).catch(() => undefined)
    this.current?.abort()
    await until(Promise.allSettled(this.draining), deadline(at))
  }
}
