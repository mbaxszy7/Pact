import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

import { hasUnsafeGlobTraversal } from '../local-read-glob'
import { collectAgyTargetPaths } from '../native-file-changes'
import { buildCompactArgsFingerprint, mergePlainArgsRecords } from './frame-validator'
import {
  canonicalizeTargetPathFailClosed,
  extractAgyPathEvidenceFromArgs,
  hasAgyDiffContent,
  isRelativeInsideRoot,
  isTargetInsideAnyAgyAppDataDir,
  isUnsafeAgyLocalReadPathSyntax,
} from './role-readonly-guard'
import { isPlainObject, type AgyToolState, type ValidatedAgyFrame } from './types'

interface CheckedPath {
  readonly raw: string
  readonly isRecursiveSearch: boolean
}

export interface AgyReadOnlyCommandGrant {
  readonly argsDigest: string
  readonly commandLine: string
  readonly effectiveCwd: string
  readonly checkedPaths: readonly CheckedPath[]
}

export function hasAgySecurityWarningOption(options: unknown): boolean {
  if (!Array.isArray(options)) return false
  return options.some((option) => {
    const meta = isPlainObject(option) ? Reflect.get(option, '_meta') : undefined
    return isPlainObject(meta) && Object.hasOwn(meta, 'agy.security.warning')
  })
}

const cwdKeys = ['Cwd', 'cwd', 'WorkingDirectory', 'workingDirectory', 'working_directory']
const allowedKeys = new Set([
  ...cwdKeys,
  'CommandLine',
  'IsDaemon',
  'toolSummary',
  'WaitMsBeforeAsync',
  'NotificationTimeoutSeconds',
])

function isCommandName(name: unknown): boolean {
  return typeof name === 'string' && name.trim().toLowerCase() === 'run_command'
}

function compatibleState(state: AgyToolState): boolean {
  return (
    !state.completedEmitted &&
    !state.denyPendingPermissions &&
    !state.toolIdentityConflicted &&
    !state.argsConflicted &&
    !state.invalidStatus &&
    !state.invalidProgressToken &&
    !state.observedFileEdit &&
    !state.observedMoveOrRename &&
    !state.observedTargetEvidenceIncomplete &&
    (state.explicitToolName === undefined || isCommandName(state.explicitToolName)) &&
    (state.observedKind === undefined || state.observedKind === 'execute') &&
    (state.locations === undefined || state.locations.length === 0) &&
    !state.observedTargetPaths?.length &&
    !hasAgyDiffContent({ content: state.content })
  )
}

export function createAgyReadOnlyCommandGrant(params: {
  readonly exactToolName: string
  readonly toolCall: unknown
  readonly validated: ValidatedAgyFrame
  readonly argsEvidence: ValidatedAgyFrame['argsEvidence']
  readonly cwd: string
  readonly appDataDirs: readonly string[]
  readonly existingTool?: AgyToolState | undefined
  readonly platform?: NodeJS.Platform | undefined
}): AgyReadOnlyCommandGrant | undefined {
  const { toolCall, validated, argsEvidence, existingTool } = params
  if (
    (params.platform ?? process.platform) === 'win32' ||
    validated.explicitToolNameInvalid ||
    validated.mcpWrapper !== undefined ||
    !isCommandName(params.exactToolName) ||
    !isCommandName(validated.explicitToolName) ||
    !isPlainObject(toolCall) ||
    !isCommandName(toolCall.name) ||
    (toolCall.kind !== undefined && toolCall.kind !== 'execute') ||
    (toolCall.locations !== undefined &&
      (!Array.isArray(toolCall.locations) || toolCall.locations.length > 0)) ||
    hasAgyDiffContent(toolCall) ||
    (existingTool && !compatibleState(existingTool)) ||
    argsEvidence.kind !== 'present'
  )
    return undefined

  // Check the permission frame itself even when no tool notification has been pinned yet.
  const collected = collectAgyTargetPaths(toolCall)
  const extracted = extractAgyPathEvidenceFromArgs(toolCall)
  if (
    !collected.complete ||
    collected.hasMoveTarget ||
    collected.paths.length > 0 ||
    !extracted.complete ||
    extracted.paths.length > 0 ||
    extracted.hasUnambiguousMoveKey ||
    extracted.hasGenericMoveKey
  )
    return undefined

  // Validate both records before merging, including keys that could affect object assignment.
  for (const record of [existingTool?.mergedArgs, argsEvidence.args]) {
    if (
      record &&
      Object.keys(record).some((key) => record[key] !== undefined && !allowedKeys.has(key))
    )
      return undefined
  }
  const merged = mergePlainArgsRecords(existingTool?.mergedArgs, argsEvidence.args)
  if (merged.kind !== 'ok') return undefined
  const { args } = merged
  const { CommandLine: commandLine, WaitMsBeforeAsync, NotificationTimeoutSeconds } = args
  const aliases = cwdKeys.filter((key) => args[key] !== undefined)
  const directory = aliases[0] === undefined ? '.' : args[aliases[0]]
  if (
    typeof commandLine !== 'string' ||
    Buffer.byteLength(commandLine, 'utf8') > 4096 ||
    aliases.length > 1 ||
    typeof directory !== 'string' ||
    (args.IsDaemon !== undefined && args.IsDaemon !== false) ||
    (args.toolSummary !== undefined && typeof args.toolSummary !== 'string') ||
    (WaitMsBeforeAsync !== undefined && !Number.isFinite(WaitMsBeforeAsync)) ||
    (NotificationTimeoutSeconds !== undefined && !Number.isFinite(NotificationTimeoutSeconds))
  )
    return undefined

  // Defaults are execution assumptions only. Hash exactly what the frame accumulator observed.
  const argsDigest = buildCompactArgsFingerprint(args, true)?.fullDigest
  const observed = existingTool?.observedArgsFingerprint
  if (!argsDigest || (observed && observed.fullDigest !== argsDigest)) return undefined
  const inspection = inspectCommand(commandLine, directory, aliases.length > 0, params)
  return inspection && { argsDigest, commandLine, ...inspection }
}

export function isAgyReadOnlyCommandGrantCurrent(params: {
  readonly grant: AgyReadOnlyCommandGrant
  readonly trackedToolState: AgyToolState
  readonly cwd: string
  readonly appDataDirs: readonly string[]
  readonly platform?: NodeJS.Platform | undefined
}): boolean {
  const { grant, trackedToolState, platform = process.platform } = params
  const fingerprint = trackedToolState.observedArgsFingerprint
  if (
    platform === 'win32' ||
    !compatibleState(trackedToolState) ||
    !isCommandName(trackedToolState.explicitToolName) ||
    fingerprint?.fullDigest !== grant.argsDigest
  )
    return false
  // Re-derive file-only requirements and Git's path/revision distinction from the bounded line.
  const current = inspectCommand(
    grant.commandLine,
    grant.effectiveCwd,
    cwdKeys.some((key) => fingerprint.keyDigests.has(key)),
    params,
  )
  return (
    current?.effectiveCwd === grant.effectiveCwd &&
    isDeepStrictEqual(current.checkedPaths, grant.checkedPaths)
  )
}

interface Command {
  readonly words: string[]
  readonly piped: boolean
}

// Sticky matching consumes one whole word or operator. Only long options may join
// an unquoted prefix to a quoted value. No shell expansion or second tokenization.
function tokenize(line: string): Command[] | undefined {
  // oxlint-disable-next-line no-control-regex -- Only ASCII space and tab may separate words.
  if (/[\0-\x08\x0a-\x1f\x7f\x85\u2028\u2029\ufeff]/u.test(line)) return undefined
  const token =
    /[ \t]*(?:(&&|\|)|(?:(--[a-z-]+=)?(?:'([^'\\]*)'|"((?:[^"\\$\x60]|\\.)*)")|([a-zA-Z0-9._/:,+-][a-zA-Z0-9._/:=@,+-]*))(?=$|[ \t&|]))/uy
  let command: Command = { words: [], piped: false }
  const commands = [command]
  let count = 0
  let end = line.length
  while (line[end - 1] === ' ' || line[end - 1] === '\t') end--
  while (token.lastIndex < end) {
    const match = token.exec(line)
    if (!match || ++count > 128) return undefined
    const [, operator, prefix, single, double, plain] = match
    if (operator) {
      if (!command.words.length || commands.length >= 8) return undefined
      command = { words: [], piped: operator === '|' }
      commands.push(command)
    } else {
      if (!command.words.length && !plain) return undefined
      // Double quotes preserve regex escapes such as \|. Single quotes never admit
      // backslashes because Fish and POSIX shells disagree about escaped quotes.
      const value = plain ?? single ?? double?.replace(/\\(["\\$\x60])/gu, '$1')
      if (!value) return undefined
      command.words.push((prefix ?? '') + value)
    }
  }
  return command.words.length ? commands : undefined
}

type TargetKind = 'file' | 'entry' | 'recursive' | 'git'
type CheckPath = (raw: string, kind: TargetKind) => boolean | 'revision'

function safePath(raw: string): boolean {
  return (
    !isUnsafeAgyLocalReadPathSyntax(raw) &&
    !/^[-~]/u.test(raw) &&
    !/[\x85\u2028\u2029\ufeff]/u.test(raw) &&
    !raw.split('/').includes('..')
  )
}

function inspectCommand(
  commandLine: string,
  directory: string,
  explicit: boolean,
  { cwd, appDataDirs }: { readonly cwd: string; readonly appDataDirs: readonly string[] },
) {
  const commands = tokenize(commandLine)
  if (!commands || !safePath(directory)) return undefined
  try {
    const root = realpathSync(cwd)
    if (!lstatSync(resolve(cwd)).isDirectory()) return undefined
    // Normalize the session prefix too (e.g. the macOS /var alias).
    const absolute = (base: string, raw: string): string =>
      isAbsolute(raw) && isRelativeInsideRoot(cwd, raw)
        ? resolve(root, relative(cwd, raw))
        : resolve(base, raw)
    const effectiveCwd = absolute(root, directory)
    if (
      !safePath(effectiveCwd) ||
      !isRelativeInsideRoot(root, effectiveCwd) ||
      !lstatSync(effectiveCwd).isDirectory() ||
      realpathSync(effectiveCwd) !== effectiveCwd ||
      isTargetInsideAnyAgyAppDataDir(effectiveCwd, root, appDataDirs, explicit)
    )
      return undefined

    const checkedPaths: CheckedPath[] = []
    const check: CheckPath = (raw, kind) => {
      if (!safePath(raw) || checkedPaths.length >= 16) return false
      const target = absolute(effectiveCwd, raw)
      const recursive = kind === 'recursive' || kind === 'git'
      if (
        !isRelativeInsideRoot(root, target) ||
        isTargetInsideAnyAgyAppDataDir(target, root, appDataDirs, recursive)
      )
        return false
      // If AGY falls back to the session directory, the same relative operand
      // must still be contained. Only the effective target has to exist.
      if (effectiveCwd !== root && !isAbsolute(raw)) {
        const alternate = resolve(root, raw)
        const other = lstatSync(alternate, { throwIfNoEntry: false })
        if (
          (other && !other.isFile() && (kind === 'file' || !other.isDirectory())) ||
          canonicalizeTargetPathFailClosed(alternate, root) !== alternate ||
          isTargetInsideAnyAgyAppDataDir(alternate, root, appDataDirs, recursive)
        )
          return false
      }
      const stat = lstatSync(target, { throwIfNoEntry: false })
      // Only a genuinely missing Git operand can be interpreted as a revision.
      if (!stat)
        return kind === 'git' && canonicalizeTargetPathFailClosed(target, root) === target
          ? 'revision'
          : false
      if (
        (!stat.isFile() && (kind === 'file' || !stat.isDirectory())) ||
        realpathSync(target) !== target
      )
        return false
      checkedPaths.push({ raw, isRecursiveSearch: recursive })
      return true
    }
    for (const { words, piped } of commands) {
      const [program, ...args] = words
      if (
        program === 'git' ? !checkGit(args, check) : !checkInspection(program!, args, piped, check)
      )
        return undefined
    }
    return { effectiveCwd, checkedPaths }
  } catch {
    return undefined
  }
}

function flags(list: string): ReadonlySet<string> {
  return new Set(list.trim().split(/\s+/u))
}

const gitFlags = new Map([
  [
    'status',
    flags(`
      -s --short -b --branch --porcelain --porcelain=v1 --porcelain=v2 -u -uno -unormal -uall
      --untracked-files --untracked-files=no --untracked-files=normal --untracked-files=all
      --ignored --ignored=no --ignored=traditional --ignored=matching --no-ahead-behind --renames
      --no-renames -z --show-stash
    `),
  ],
  [
    'diff',
    flags(`
      --stat --numstat --shortstat --summary --name-only --name-status --cached --staged
      --no-ext-diff --no-textconv --no-color --color --color=never --color=always --color=auto
      --check --ignore-space-change -b --ignore-all-space -w --ignore-blank-lines --word-diff
      --word-diff=plain --word-diff=porcelain --word-diff=none --minimal --patience --histogram
      -M --find-renames -C --find-copies
    `),
  ],
  [
    'log',
    flags(`
      --oneline --stat --numstat --name-only --name-status --graph --decorate --no-decorate --all
      --first-parent --merges --no-merges --reverse --no-color --no-patch -s --abbrev-commit
      --patch -p --pretty=oneline --pretty=short --pretty=medium --pretty=full --pretty=fuller
      --pretty=reference
    `),
  ],
  [
    'show',
    flags(
      '--stat --numstat --name-only --name-status --no-patch -s --oneline --no-color --no-ext-diff --no-textconv',
    ),
  ],
])

function integer(value: string | undefined, max: number, min = 1): boolean {
  return (
    value !== undefined && /^[0-9]+$/u.test(value) && Number(value) >= min && Number(value) <= max
  )
}

function revision(word: string, range: boolean): boolean {
  const refs = word.split(/\.\.\.?/u)
  return (
    word.length <= 256 &&
    refs.length <= (range ? 2 : 1) &&
    refs.every((ref) => {
      if (ref.includes('/') && !/^(?:origin|refs\/(?:heads|tags|remotes))\//u.test(ref))
        return false
      return ref.split('/').every((part) => /^[a-zA-Z0-9_@][a-zA-Z0-9._@-]*$/u.test(part))
    })
  )
}

function checkGit(args: string[], check: CheckPath): boolean {
  let i = 0
  while (args[i] === '--no-pager') i++
  const sub = args[i++]
  if (!sub) return false
  const allowed = gitFlags.get(sub)
  if (!allowed) return false
  let revisions = sub === 'status' ? 0 : sub === 'show' ? 1 : 2
  let hasPathOperand = false
  let pathsOnly = false
  for (; i < args.length; i++) {
    const word = args[i]!
    if (!pathsOnly && word === '--') {
      pathsOnly = true
      continue
    }
    if (!pathsOnly && word.startsWith('-')) {
      if (allowed.has(word)) continue
      if (
        (sub === 'diff' || sub === 'show') &&
        integer(/^(?:-U|--unified=)(\d+)$/u.exec(word)?.[1], 1000, 0)
      )
        continue
      if (sub === 'diff' && /^--diff-filter=[ACDMRTUXB*]+$/u.test(word)) continue
      if (sub === 'log') {
        if (word === '-n' && integer(args[++i], 500)) continue
        if (integer(/^(?:-|--max-count=)(\d+)$/u.exec(word)?.[1], 500)) continue
        if (/^--(?:since|until|after|before|author|grep)=.+$/u.test(word)) continue
        if ((word === '-S' || word === '-G') && args[i + 1] && !args[i + 1]!.startsWith('-')) {
          i++
          continue
        }
      }
      return false
    }
    if (/[:*?[\]]/u.test(word)) return false
    const maybeRef = !pathsOnly && revisions > 0 && revision(word, sub !== 'show')
    if (!pathsOnly && sub === 'show' && !maybeRef) return false
    const result = check(word, maybeRef ? 'git' : 'recursive')
    if (!result) return false
    if (sub === 'show' && !pathsOnly && result !== 'revision') return false
    if (result === 'revision') revisions--
    else {
      pathsOnly = true
      hasPathOperand = true
    }
  }
  return hasPathOperand || check('.', 'recursive') === true
}

const grepFlags = flags(`
  --line-number --ignore-case --fixed-strings --extended-regexp --word-regexp
  --files-with-matches --count --recursive --no-filename --with-filename
`)
const rgFlags = flags(`
  --line-number --no-line-number --ignore-case --case-sensitive --smart-case --fixed-strings
  --word-regexp --files-with-matches --files --count --count-matches --invert-match
  --only-matching --with-filename --no-filename --hidden --no-heading --heading --vimgrep
  --json --stats --no-config --no-ignore
`)
const lsFlags = flags('--all --almost-all --human-readable --directory --reverse')
const catFlags = flags('--number --number-nonblank --squeeze-blank')
const wcFlags = flags('--lines --words --bytes --chars')

function checkSearch(args: string[], rg: boolean, piped: boolean, check: CheckPath): boolean {
  let recursive = rg
  let hasPattern = false
  let files = false
  let i = 0
  while (args[i]?.startsWith('-')) {
    const flag = args[i++]!
    if (flag === '--') break
    if (
      rg
        ? rgFlags.has(flag) || /^-[nNisSFwlcvoHIu]+$/u.test(flag)
        : grepFlags.has(flag) || /^-[rniwxlLcvoqshHEFGI]+$/u.test(flag)
    ) {
      if (flag === '--files') files = true
      if (flag === '--recursive' || (!flag.startsWith('--') && flag.includes('r'))) recursive = true
      continue
    }
    if (/^--color=(?:never|always|auto)$/u.test(flag)) continue
    const equals = flag.indexOf('=')
    const key = equals < 0 ? flag : flag.slice(0, equals)
    const value = equals < 0 ? args[i++] : flag.slice(equals + 1)
    if (!value || (equals >= 0 && !key.startsWith('--'))) return false
    if (key === '-e') {
      hasPattern = true
      continue
    }
    if ((key === '-m' || (rg && key === '--max-count')) && integer(value, 10000)) continue
    if (/^-[ABC]$/u.test(key) && integer(value, 200, 0)) continue
    if (rg && key === '--max-depth' && integer(value, 50)) continue
    if (key.startsWith('--') && equals < 0) return false
    if (rg) {
      if (['-g', '--glob', '--iglob'].includes(key) && !hasUnsafeGlobTraversal(value)) continue
      if (['-t', '-T', '--type', '--type-not'].includes(key) && /^[a-zA-Z0-9]+$/u.test(value))
        continue
    } else if (!hasUnsafeGlobTraversal(value)) {
      if (key === '--include' || key === '--exclude') continue
      if (key === '--exclude-dir' && !/[\\/]/u.test(value) && !value.includes('..')) continue
    }
    return false
  }
  if (!files && !hasPattern && !args[i++]) return false
  if (i === args.length) {
    if (piped && !files && (rg || !recursive)) return true
    return recursive && check('.', 'recursive') === true
  }
  return args.slice(i).every((path) => check(path, recursive ? 'recursive' : 'entry'))
}

function checkInspection(
  program: string,
  args: string[],
  piped: boolean,
  check: CheckPath,
): boolean {
  if (program === 'rg' || /^(?:grep|egrep|fgrep)$/u.test(program))
    return checkSearch(args, program === 'rg', piped, check)
  if (!['ls', 'head', 'tail', 'cat', 'wc', 'nl'].includes(program)) return false
  let i = 0
  while (args[i]?.startsWith('-')) {
    const flag = args[i++]!
    if (flag === '--') break
    if (program === 'ls' && (lsFlags.has(flag) || /^-[laAhd1trSFp]+$/u.test(flag))) continue
    if (program === 'wc' && (wcFlags.has(flag) || /^-[lwcm]+$/u.test(flag))) continue
    if (program === 'cat' && (catFlags.has(flag) || /^-[nbs]+$/u.test(flag))) continue
    if (program === 'head' || program === 'tail') {
      if (flag === '-q' || flag === '--quiet' || flag === '-v') continue
      if (flag === '-n' && integer(args[i++], 10000)) continue
      if (flag === '-c' && integer(args[i++], 1048576)) continue
      if (integer(/^(?:-|--lines=)(\d+)$/u.exec(flag)?.[1], 10000)) continue
      if (integer(/^--bytes=(\d+)$/u.exec(flag)?.[1], 1048576)) continue
    }
    if (program === 'nl') {
      if (/^-b[atn]$/u.test(flag)) continue
      if (flag === '-b' && /^[atn]$/u.test(args[i++] ?? '')) continue
      if (flag === '-w' && integer(args[i++], 20)) continue
      if (flag === '-s' && /^[a-zA-Z0-9 .,:|_-]{1,16}$/u.test(args[i++] ?? '')) continue
    }
    return false
  }
  if (i === args.length) return program === 'ls' ? check('.', 'entry') === true : piped
  return args
    .slice(i)
    .every((path) => !path.startsWith('+') && check(path, program === 'ls' ? 'entry' : 'file'))
}
