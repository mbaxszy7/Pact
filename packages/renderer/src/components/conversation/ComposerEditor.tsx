/* oxlint-disable jsx-a11y/prefer-tag-over-role -- A rich editable combobox needs native DOM atoms, which input/select cannot contain. */
import { BookOpen, CornerUpLeft } from 'lucide-react'
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from 'react'
import { createPortal } from 'react-dom'

import {
  agentDisplayName,
  composerSkillSelectionsSchema,
  type ComposerSkillSelection,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { usePactScrollbars } from '../ui/ScrollArea'
import {
  assertComposerEditCapacity,
  assertComposerEditLengths,
  assertComposerInverseCapacity,
  assertComposerReplacementCapacity,
  COMPOSER_HISTORY_BYTES,
} from './composer-capacity'
import { composerClipboardDigest } from './composer-clipboard-digest'
import {
  collectNonSkillComposerAtoms,
  composerDifference,
  composerListCommand,
  formatComposerLists,
  indexComposerLists,
  normalizeWorkspaceFilePath,
  replaceComposerDocument,
  sameComposerDocument,
  wholeComposerAtoms,
  type ComposerDocument,
  type ComposerAtom,
  type ComposerRange,
  type ComposerReplacement,
  type ComposerListIndex,
} from './composer-document'

function composerAtomCanonicalText(atom: ComposerAtom): string {
  if ('kind' in atom) {
    if (atom.kind === 'file') return `@${atom.path}`
    if (atom.kind === 'main') return atom.token
    return `/${atom.name}`
  }
  return `/${atom.name}`
}

interface ComposerApplyOptions {
  preserveExternalFocus?: boolean | undefined
  rethrowCapacity?: boolean | undefined
}

export interface ComposerEditorHandle {
  focus(): void
  selection(): ComposerRange
  select(start: number, end?: number): void
  document(): ComposerDocument
  isComposing(): boolean
  refuseEdit(message: string): void
  apply(
    value: ComposerDocument,
    selection: ComposerRange,
    replacements?: ComposerReplacement[],
    options?: ComposerApplyOptions,
  ): boolean
}
interface HistoryEntry {
  start: number
  deleted: string
  inserted: string
  beforeSkills?: ComposerSkillSelection[]
  afterSkills?: ComposerSkillSelection[]
  beforeMention: ComposerDocument['mention']
  afterMention: ComposerDocument['mention']
  beforeRoute: ComposerDocument['route']
  afterRoute: ComposerDocument['route']
  beforeRange: ComposerRange
  afterRange: ComposerRange
  bytes: number
}
interface Atom {
  host: HTMLSpanElement
  token: ComposerAtom
  key: string
}
class ComposerAdmissionRefused extends Error {}
const encoder = new TextEncoder()
const HISTORY_ITEMS = 100
const CLIPBOARD_V2_TYPE = 'application/x-pact-composer-skills-v2'
const CLIPBOARD_METADATA_BYTES = 64 * 1024

/** The DOM is an editing projection. Canonical drafts and atom identities remain typed facts. */
export function ComposerEditor({
  value,
  disabled,
  allowPactCommands = true,
  allowMainMentions = false,
  placeholder,
  onChange,
  admitEdit,
  onCursor,
  onKeyDown,
  onSkillOpen,
  onFileMentionOpen,
  onImages,
  onNotice,
  editorRef,
  controls,
  activeDescendant,
  describedBy,
  expanded,
}: {
  value: ComposerDocument
  disabled: boolean
  allowPactCommands?: boolean | undefined
  allowMainMentions?: boolean | undefined
  placeholder: string
  onChange: (value: ComposerDocument, cursor: number, composing: boolean) => boolean | void
  admitEdit?: ((nextChars: number) => boolean) | undefined
  onCursor: (cursor: number) => void
  onKeyDown: (event: KeyboardEvent) => void
  onImages?: ((files: readonly File[]) => void) | undefined
  onSkillOpen: (skill: ComposerSkillSelection) => void
  onFileMentionOpen?: ((path: string) => void) | undefined
  onNotice: (message: string) => void
  editorRef: Ref<ComposerEditorHandle>
  controls?: string | undefined
  activeDescendant?: string | undefined
  describedBy?: string | undefined
  expanded: boolean
}): React.JSX.Element {
  const { t } = useI18n()
  const hostRef = useRef<HTMLDivElement>(null)
  const scrollHostRef = useRef<HTMLDivElement>(null)
  // Attach OverlayScrollbars before child/parent layout effects so handoff focus/caret is preserved.
  usePactScrollbars({ hostRef: scrollHostRef, viewportRef: hostRef, axis: 'y' })
  const model = useRef(value)
  const callbacks = useRef({
    onChange,
    admitEdit,
    onCursor,
    onKeyDown,
    onSkillOpen,
    onFileMentionOpen,
    onImages,
    onNotice,
    disabled,
    allowPactCommands,
    allowMainMentions,
    t,
  })
  const ownedAtoms = useRef(new Map<Node, ComposerAtom>())
  const ownedMarkers = useRef(new Map<Node, string>())
  const ownedRows = useRef(new Map<Node, boolean>())
  const ownedTailBreak = useRef<HTMLBRElement | undefined>(undefined)
  const listIndex = useRef<ComposerListIndex | undefined>(undefined)
  const capacityNotice = useRef(false)
  const editFailureNotified = useRef(false)
  const pendingFormatting = useRef(false)
  const notifyEditingFailure = useCallback((message: string): void => {
    if (editFailureNotified.current) return
    editFailureNotified.current = true
    callbacks.current.onNotice(message)
  }, [])
  const [atoms, setAtoms] = useState<Atom[]>([])
  const atomNodes = useRef<Atom[]>([])
  const beforeRange = useRef<ComposerRange | undefined>(undefined)
  const composing = useRef(false)
  const compositionBefore = useRef<
    { document: ComposerDocument; range: ComposerRange } | undefined
  >(undefined)
  const lastRange = useRef<ComposerRange>({ start: value.text.length, end: value.text.length })
  const reportedCursor = useRef(value.text.length)
  const history = useRef<HistoryEntry[]>([])
  const historyIndex = useRef(0)
  const published = useRef<ComposerDocument | undefined>(undefined)
  const publishedProject = useRef<typeof project | undefined>(undefined)
  const selectAfterCommit = useRef<ComposerRange | undefined>(undefined)
  const [historyRevision, setHistoryRevision] = useState(0)
  const [ownerId] = useState(() => crypto.randomUUID())
  const lastEditingState = useRef('')
  const publishEditingState = useCallback((): void => {
    const state = {
      ownerId,
      focused: Boolean(hostRef.current?.contains(document.activeElement)),
      editable: !callbacks.current.disabled,
      composing: composing.current,
      canUndo: historyIndex.current > 0,
      canRedo: historyIndex.current < history.current.length,
    }
    const key = JSON.stringify(state)
    if (lastEditingState.current === key) return
    lastEditingState.current = key
    void window.pact.setComposerEditingState(state).catch(() => undefined)
  }, [ownerId])

  const isPlaceholderBreak = useCallback((node: HTMLBRElement): boolean => {
    if (node === ownedTailBreak.current) return true
    const parent = node.parentElement
    // Native clearing may retain zero-length Text fragments beside its empty-container BR.
    // Stop at the nearest meaningful sibling; real LF/space and owned elements remain content.
    let previous = node.previousSibling,
      next = node.nextSibling
    while (previous instanceof Text && previous.data.length === 0)
      previous = previous.previousSibling
    while (next instanceof Text && next.data.length === 0) next = next.nextSibling
    if (parent && !previous && !next) return true
    const ownedBody =
      parent?.parentElement &&
      ownedRows.current.has(parent.parentElement) &&
      parent === parent.parentElement.lastElementChild
    return Boolean(
      (parent === hostRef.current || ownedBody) &&
      !node.nextSibling &&
      node.previousSibling &&
      ownedAtoms.current.has(node.previousSibling),
    )
  }, [])
  const nodeLength = useCallback(
    function length(node: Node): number {
      const marker = ownedMarkers.current.get(node)
      if (marker !== undefined) return marker.length
      const atom = ownedAtoms.current.get(node)
      if (atom) return composerAtomCanonicalText(atom).length
      if (node instanceof Text) return node.data.length
      if (node instanceof HTMLBRElement) return isPlaceholderBreak(node) ? 0 : 1
      return (
        (ownedRows.current.get(node) ? 1 : 0) +
        [...node.childNodes].reduce((sum, child) => sum + length(child), 0)
      )
    },
    [isPlaceholderBreak],
  )
  const offsetAt = useCallback(
    (node: Node, offset: number, edge: 'start' | 'end'): number => {
      const host = hostRef.current
      if (!host || !host.contains(node)) return lastRange.current[edge]
      let current: Node | null = node
      while (
        current &&
        current !== host &&
        !ownedAtoms.current.has(current) &&
        !ownedMarkers.current.has(current)
      )
        current = current.parentNode
      let total = 0
      if (current && (ownedAtoms.current.has(current) || ownedMarkers.current.has(current))) {
        node = current
        total = edge === 'end' ? nodeLength(current) : 0
      } else
        total =
          node instanceof Text
            ? Math.min(offset, node.data.length)
            : [...node.childNodes]
                .slice(0, offset)
                .reduce((sum, child) => sum + nodeLength(child), 0)
      while (node !== host && node.parentNode) {
        if (ownedRows.current.get(node)) total++
        for (let sibling = node.previousSibling; sibling; sibling = sibling.previousSibling)
          total += nodeLength(sibling)
        node = node.parentNode
      }
      return total
    },
    [nodeLength],
  )
  const selection = useCallback((): ComposerRange => {
    const selected = window.getSelection()
    const host = hostRef.current
    if (
      !selected ||
      !host ||
      selected.rangeCount !== 1 ||
      !host.contains(selected.getRangeAt(0).commonAncestorContainer)
    )
      return lastRange.current
    const range = selected.getRangeAt(0)
    const result = {
      start: offsetAt(range.startContainer, range.startOffset, 'start'),
      end: offsetAt(range.endContainer, range.endOffset, 'end'),
    }
    if (selected.isCollapsed) {
      let node: Node | null = range.startContainer
      while (node && node !== host && !ownedMarkers.current.has(node)) node = node.parentNode
      if (node && ownedMarkers.current.has(node)) result.start = result.end
    }
    lastRange.current = result
    return result
  }, [offsetAt])
  const select = useCallback(
    (start: number, end = start): void => {
      const host = hostRef.current
      if (!host) return
      if (start === end) {
        for (const [node, marker] of ownedMarkers.current) {
          const beginning = offsetAt(node, 0, 'start')
          if (start >= beginning && start < beginning + marker.length)
            start = end = beginning + marker.length
        }
      }
      const boundary = (offset: number, edge: 'start' | 'end'): [Node, number] => {
        const descend = (container: Node, position: number): [Node, number] => {
          if (container instanceof Text)
            return [container, Math.min(position, container.data.length)]
          if (container instanceof HTMLBRElement && container.parentNode) {
            const siblings: Node[] = [...container.parentNode.childNodes]
            return [container.parentNode, siblings.indexOf(container)]
          }
          if (ownedAtoms.current.has(container) || ownedMarkers.current.has(container)) {
            if (
              start === end &&
              ownedMarkers.current.has(container) &&
              position === nodeLength(container) &&
              container.nextSibling
            )
              return descend(container.nextSibling, 0)
            const parent = container.parentNode!
            const siblings: Node[] = [...parent.childNodes]
            const index = siblings.indexOf(container)
            return [
              parent,
              index +
                (position === nodeLength(container) || (position > 0 && edge === 'end') ? 1 : 0),
            ]
          }
          if (ownedRows.current.get(container)) {
            if (position === 0) {
              const siblings: Node[] = [...container.parentNode!.childNodes]
              return [container.parentNode!, siblings.indexOf(container)]
            }
            position--
          }
          for (const child of container.childNodes) {
            const length = nodeLength(child)
            if (position <= length) return descend(child, position)
            position -= length
          }
          return [container, container.childNodes.length]
        }
        return descend(host, Math.max(0, Math.min(model.current.text.length, offset)))
      }
      const a = boundary(start, 'start'),
        b = boundary(end, 'end')
      const range = document.createRange()
      range.setStart(...a)
      range.setEnd(...b)
      const selected = window.getSelection()
      selected?.removeAllRanges()
      selected?.addRange(range)
      lastRange.current = { start, end }
      // Avoid synchronous forced reflow (getBoundingClientRect) on short single-line typing
      // when the composer is not scrolled.
      if (
        host.scrollTop > 0 ||
        model.current.text.length > 60 ||
        model.current.text.includes('\n')
      ) {
        let caret = range.getBoundingClientRect()
        if (!caret.height) {
          const anchor =
            range.endContainer instanceof Element
              ? range.endContainer
              : range.endContainer.parentElement
          if (anchor) caret = anchor.getBoundingClientRect()
        }
        const viewport = host.getBoundingClientRect()
        if (caret.height && caret.bottom > viewport.bottom - 8)
          host.scrollTop += caret.bottom - viewport.bottom + 8
        else if (caret.height && caret.top < viewport.top + 8)
          host.scrollTop -= viewport.top - caret.top + 8
      }
    },
    [nodeLength, offsetAt],
  )
  const project = useCallback(
    (documentValue: ComposerDocument, range?: ComposerRange): void => {
      const host = hostRef.current
      if (!host || composing.current) return
      const nodes: Node[] = [],
        nextAtoms: Atom[] = []
      const previous = new Map(atomNodes.current.map((entry) => [entry.key, entry]))
      const occurrences = new Map<string, number>()
      ownedAtoms.current.clear()
      ownedMarkers.current.clear()
      ownedRows.current.clear()
      ownedTailBreak.current = undefined
      const nonSkillAtoms = collectNonSkillComposerAtoms(documentValue, {
        allowPactCommands,
        allowMainMentions,
      })
      const tokens: ComposerAtom[] = [...documentValue.skills, ...nonSkillAtoms].toSorted(
        (a, b) => a.start - b.start,
      )
      let tokenAt = 0
      const append = (target: Node, start: number, end: number): void => {
        let cursor = start
        while (tokenAt < tokens.length && tokens[tokenAt]!.start < end) {
          const token = tokens[tokenAt++]!
          const expectedText = composerAtomCanonicalText(token)
          if (
            token.start < cursor ||
            token.end > end ||
            documentValue.text.slice(token.start, token.end) !== expectedText
          )
            continue
          if (token.start > cursor)
            target.appendChild(
              document.createTextNode(documentValue.text.slice(cursor, token.start)),
            )
          const identity =
            'agentId' in token
              ? token.id
              : 'origin' in token
                ? `universal:${token.scope}:${token.name}:${token.id}`
                : token.kind === 'file'
                  ? `file:${token.path}`
                  : token.kind === 'main'
                    ? `main:${token.token}`
                    : `pact:${token.name}`
          const number = occurrences.get(identity) ?? 0
          occurrences.set(identity, number + 1)
          const key = `${identity}:${number}`
          const atom = previous.get(key) ?? {
            key,
            token,
            host: document.createElement('span'),
          }
          atom.token = token
          atom.host.contentEditable = 'false'
          atom.host.className = 'inline-block align-baseline'
          ownedAtoms.current.set(atom.host, token)
          nextAtoms.push(atom)
          target.appendChild(atom.host)
          cursor = token.end
        }
        target.appendChild(document.createTextNode(documentValue.text.slice(cursor, end)))
      }
      let index: ComposerListIndex | undefined
      try {
        index = indexComposerLists(documentValue.text)
        if (
          index.groups.length &&
          index.rows.length * 4 + index.itemCount + tokens.length * 8 > 10_000
        )
          throw new Error('This draft exceeds the list projection capacity.')
        capacityNotice.current = false
      } catch {
        index = undefined
        const hasListSyntax = /(?:^|\n)(?:\d+\. | {4}[a-z]+\. )/u.test(documentValue.text)
        if (!capacityNotice.current && (documentValue.text.length <= 100_000 || hasListSyntax))
          notifyEditingFailure(callbacks.current.t('conversation.composer.list_capacity_exceeded'))
        capacityNotice.current = true
      }
      listIndex.current = index
      if (index?.groups.length) {
        for (const entry of index.rows) {
          const row = document.createElement('div'),
            body = document.createElement('span')
          row.className =
            entry.group === undefined
              ? 'pact-composer-row'
              : 'pact-composer-row pact-composer-list-row'
          if (entry.depth === 1) row.classList.add('pact-composer-child-row')
          ownedRows.current.set(row, entry.start > 0)
          body.className = 'pact-composer-row-body'
          if (entry.group !== undefined) {
            const marker = document.createElement('span')
            const prefix = documentValue.text.slice(entry.start, entry.contentStart)
            marker.contentEditable = 'false'
            marker.className = 'pact-composer-list-marker'
            // Display numbering without placing it in native editable surrounding text.
            // The owned Map still supplies its complete canonical prefix for copy and offsets.
            marker.setAttribute('data-list-label', prefix.trim())
            ownedMarkers.current.set(marker, prefix)
            row.appendChild(marker)
          }
          append(body, entry.group === undefined ? entry.start : entry.contentStart, entry.end)
          if (entry.contentStart === entry.end) body.replaceChildren(document.createElement('br'))
          row.appendChild(body)
          nodes.push(row)
        }
      } else {
        // Plain-text single-TextNode fast path: update Text.data in place instead of tearing down
        // and rebuilding host childNodes on every keystroke.
        if (
          tokens.length === 0 &&
          !documentValue.text.endsWith('\n') &&
          host.childNodes.length === 1 &&
          host.firstChild instanceof Text
        ) {
          if (host.firstChild.data !== documentValue.text) {
            host.firstChild.data = documentValue.text
          }
          if (atomNodes.current.length > 0) {
            atomNodes.current = []
            setAtoms([])
          }
          if (range) {
            select(range.start, range.end)
            selectAfterCommit.current = undefined
          }
          return
        }
        const fragment = document.createDocumentFragment()
        append(fragment, 0, documentValue.text.length)
        nodes.push(...fragment.childNodes)
        // A terminal LF needs an editable empty-line anchor in Chromium. The LF
        // stays in its Text node; only this owned BR contributes zero characters.
        if (documentValue.text.endsWith('\n')) {
          ownedTailBreak.current = document.createElement('br')
          nodes.push(ownedTailBreak.current)
        }
      }
      host.replaceChildren(...nodes)
      const atomsChanged = atomNodes.current.length > 0 || nextAtoms.length > 0
      atomNodes.current = nextAtoms
      if (atomsChanged) {
        setAtoms(nextAtoms)
      }
      if (range) {
        select(range.start, range.end)
        selectAfterCommit.current = atomsChanged ? range : undefined
      }
    },
    [allowPactCommands, allowMainMentions, select, notifyEditingFailure],
  )
  const remember = useCallback(
    (
      before: ComposerDocument,
      after: ComposerDocument,
      previousSelection: ComposerRange,
      afterRange: ComposerRange,
    ): (() => void) => {
      const edit = composerDifference(before.text, after.text)
      assertComposerInverseCapacity(before.text.slice(edit.start, edit.end), edit.text)
      // A compressed text splice may enclose unchanged atoms between two real edits.
      // Keep their complete facts so replay cannot delete identities inside that splice.
      const hasAnySkills = before.skills.length > 0 || after.skills.length > 0
      const skillsChanged =
        hasAnySkills &&
        (JSON.stringify(before.skills) !== JSON.stringify(after.skills) ||
          before.skills.some((skill) => skill.start < edit.end && skill.end > edit.start) ||
          after.skills.some(
            (skill) => skill.start < edit.start + edit.text.length && skill.end > edit.start,
          ))
      const deletedSlice = before.text.slice(edit.start, edit.end)
      const entry: HistoryEntry = {
        start: edit.start,
        deleted: deletedSlice,
        inserted: edit.text,
        ...(skillsChanged ? { beforeSkills: before.skills, afterSkills: after.skills } : {}),
        beforeMention: before.mention,
        afterMention: after.mention,
        beforeRoute: before.route,
        afterRoute: after.route,
        beforeRange: previousSelection,
        afterRange,
        bytes: 0,
      }
      entry.bytes =
        !skillsChanged &&
        before.mention === undefined &&
        after.mention === undefined &&
        before.route === undefined &&
        after.route === undefined &&
        deletedSlice.length + edit.text.length <= 256
          ? 160 + (deletedSlice.length + edit.text.length) * 3
          : encoder.encode(JSON.stringify(entry)).byteLength
      if (entry.bytes > COMPOSER_HISTORY_BYTES)
        throw new Error(callbacks.current.t('conversation.composer.undo_too_large'))
      return () => {
        const next = [...history.current.slice(0, historyIndex.current), entry]
        let bytes = next.reduce((sum, item) => sum + item.bytes, 0)
        while (next.length > HISTORY_ITEMS || bytes > COMPOSER_HISTORY_BYTES)
          bytes -= next.shift()!.bytes
        history.current = next
        historyIndex.current = next.length
        setHistoryRevision((revision) => revision + 1)
      }
    },
    [],
  )
  const commit = useCallback(
    (
      next: ComposerDocument,
      range: ComposerRange,
      record = true,
      render = true,
      origin?: { document: ComposerDocument; range: ComposerRange },
      options?: ComposerApplyOptions,
    ): boolean => {
      const hostFocused =
        typeof document !== 'undefined' &&
        hostRef.current !== null &&
        document.activeElement === hostRef.current
      const projectedRange = options?.preserveExternalFocus && !hostFocused ? undefined : range
      const fallbackRange =
        options?.preserveExternalFocus && !hostFocused ? undefined : lastRange.current
      if (next.skills.length > 0 && !composerSkillSelectionsSchema.safeParse(next.skills).success) {
        if (!options?.rethrowCapacity) {
          notifyEditingFailure(callbacks.current.t('conversation.composer.exceeds_capacity'))
        }
        if (!composing.current) project(model.current, fallbackRange)
        if (options?.rethrowCapacity) {
          throw new Error(callbacks.current.t('conversation.composer.exceeds_capacity'))
        }
        return false
      }
      if (
        next.skills.some((skill) => next.text.slice(skill.start, skill.end) !== `/${skill.name}`) ||
        (next.mention &&
          (next.mention.start < 0 ||
            next.text.slice(next.mention.start, next.mention.end) !== next.mention.token))
      ) {
        notifyEditingFailure(callbacks.current.t('conversation.composer.label_mismatch'))
        if (!composing.current) project(model.current, fallbackRange)
        return false
      }
      const previous = origin?.document ?? model.current
      try {
        assertComposerEditCapacity(previous.text, 0, previous.text.length, next.text)
        const installHistory =
          record && !sameComposerDocument(previous, next)
            ? remember(previous, next, origin?.range ?? lastRange.current, range)
            : undefined
        // The Hook owns cross-Session residency and may refuse before DOM/history installation.
        if (callbacks.current.onChange(next, range.end, composing.current) === false) {
          if (!composing.current) project(model.current, fallbackRange)
          return false
        }
        installHistory?.()
      } catch (error) {
        if (!composing.current) project(model.current, fallbackRange)
        if (options?.rethrowCapacity) throw error
        notifyEditingFailure(
          error instanceof Error
            ? error.message
            : callbacks.current.t('conversation.composer.draft_kept'),
        )
        return false
      }
      if (!sameComposerDocument(previous, next)) {
        editFailureNotified.current = false
      }
      pendingFormatting.current = false
      model.current = next
      published.current = next
      lastRange.current = range
      if (render) project(next, projectedRange)
      reportedCursor.current = range.end
      return true
    },
    [project, remember, notifyEditingFailure],
  )
  const replace = useCallback(
    (range: ComposerRange, text: string, skills: ComposerSkillSelection[] = []): void => {
      const expandedRange = wholeComposerAtoms(
        model.current,
        range,
        callbacks.current.allowPactCommands,
        callbacks.current.allowMainMentions,
      )
      try {
        assertComposerReplacementCapacity(
          model.current.text,
          expandedRange.start,
          expandedRange.end,
          text,
        )
        if (
          callbacks.current.admitEdit?.(
            model.current.text.length - (expandedRange.end - expandedRange.start) + text.length,
          ) === false
        )
          return
      } catch (error) {
        notifyEditingFailure(
          error instanceof Error
            ? error.message
            : callbacks.current.t('conversation.composer.draft_kept'),
        )
        return
      }
      const next = replaceComposerDocument(model.current, { ...expandedRange, text })
      next.skills = [
        ...next.skills,
        ...skills.map((entry) => ({
          ...entry,
          start: entry.start + expandedRange.start,
          end: entry.end + expandedRange.start,
        })),
      ].toSorted((a, b) => a.start - b.start)
      const cursor = expandedRange.start + text.length
      try {
        const edited = formatComposerLists(model.current, next, [{ ...expandedRange, text }], {
          start: cursor,
          end: cursor,
        })
        commit(edited.document, edited.selection)
      } catch (error) {
        notifyEditingFailure(
          error instanceof Error
            ? error.message
            : callbacks.current.t('conversation.composer.list_edit_failed'),
        )
      }
    },
    [commit, notifyEditingFailure],
  )
  const undo = useCallback(
    (redo: boolean): void => {
      const entry = history.current[redo ? historyIndex.current : historyIndex.current - 1]
      if (!entry || callbacks.current.disabled || composing.current) return
      const deleted = redo ? entry.deleted : entry.inserted,
        inserted = redo ? entry.inserted : entry.deleted
      if (
        callbacks.current.admitEdit?.(
          model.current.text.length - deleted.length + inserted.length,
        ) === false
      )
        return
      let next: ComposerDocument
      try {
        next = replaceComposerDocument(model.current, {
          start: entry.start,
          end: entry.start + deleted.length,
          text: inserted,
        })
      } catch (error) {
        notifyEditingFailure(
          error instanceof Error
            ? error.message
            : callbacks.current.t('conversation.composer.draft_kept'),
        )
        return
      }
      const skills = redo ? entry.afterSkills : entry.beforeSkills
      if (skills) next.skills = skills
      next.mention = redo ? entry.afterMention : entry.beforeMention
      next.route = redo ? entry.afterRoute : entry.beforeRoute
      if (!commit(next, redo ? entry.afterRange : entry.beforeRange, false)) return
      historyIndex.current += redo ? 1 : -1
      setHistoryRevision((revision) => revision + 1)
    },
    [commit, notifyEditingFailure],
  )
  const readDom = useCallback(
    (
      editRange?: ComposerRange,
      initial = model.current,
    ): { document: ComposerDocument; edit: ComposerReplacement } => {
      const host = hostRef.current
      let text = '',
        nodes = 0,
        chars = 0
      const pieces: string[] = []
      const appendText = (piece: string): void => {
        chars += piece.length
        assertComposerEditLengths(initial.text.length, chars)
        pieces.push(piece)
      }
      const skills: ComposerSkillSelection[] = []
      const visit = (node: Node): void => {
        if (++nodes > 10_000) throw new Error('Composer markup capacity exceeded')
        const marker = ownedMarkers.current.get(node)
        if (marker !== undefined) {
          appendText(marker)
          return
        }
        const skill = ownedAtoms.current.get(node)
        if (skill) {
          const start = chars
          appendText(composerAtomCanonicalText(skill))
          if ('agentId' in skill || 'origin' in skill) skills.push({ ...skill, start, end: chars })
          return
        }
        if (node instanceof Text) appendText(node.data)
        else if (node instanceof HTMLBRElement) {
          if (!isPlaceholderBreak(node)) appendText('\n')
        } else {
          if (ownedRows.current.has(node)) {
            if (ownedRows.current.get(node)) appendText('\n')
          } else if (
            node instanceof HTMLDivElement &&
            node !== host &&
            chars &&
            !pieces.at(-1)?.endsWith('\n')
          )
            appendText('\n')
          for (const child of node.childNodes) visit(child)
        }
      }
      if (host) for (const child of host.childNodes) visit(child)
      if (callbacks.current.admitEdit?.(chars) === false)
        throw new ComposerAdmissionRefused(
          callbacks.current.t('conversation.composer.memory_limit'),
        )
      text = pieces.join('')
      const prefix = editRange ? initial.text.slice(0, editRange.start) : ''
      const suffix = editRange ? initial.text.slice(editRange.end) : ''
      if (
        editRange &&
        (!text.startsWith(prefix) ||
          !text.endsWith(suffix) ||
          text.length < prefix.length + suffix.length)
      )
        throw new Error('Native edit did not match its input range')
      // Native DOM supplies text; the actual pre-edit range supplies structural identity.
      const edit = editRange
        ? { ...editRange, text: text.slice(prefix.length, text.length - suffix.length) }
        : composerDifference(initial.text, text)
      const next = replaceComposerDocument(initial, edit)
      next.skills = skills
      return { document: next, edit }
    },
    [isPlaceholderBreak],
  )
  useEffect(() => {
    // Availability changes, not each keystroke, are the native menu's disposable projection.
    if (historyRevision >= 0 && disabled === callbacks.current.disabled) publishEditingState()
  }, [historyRevision, disabled, publishEditingState])
  useEffect(() => {
    const host = hostRef.current
    if (!host) return undefined
    host.addEventListener('focusin', publishEditingState)
    host.addEventListener('focusout', publishEditingState)
    const unsubscribe = window.pact.onComposerEditCommand((command) => {
      const focused = host.contains(document.activeElement)
      const allowed =
        command.ownerId === ownerId &&
        command.expiresAt >= Date.now() &&
        !callbacks.current.disabled &&
        !composing.current
      if (focused && allowed) undo(command.action === 'redo')
      void window.pact
        .settleComposerEdit({
          ownerId: command.ownerId,
          requestId: command.requestId,
          disposition: !focused ? 'native_target' : allowed ? 'handled' : 'blocked',
        })
        .catch(() => undefined)
      publishEditingState()
    })
    return () => {
      unsubscribe()
      host.removeEventListener('focusin', publishEditingState)
      host.removeEventListener('focusout', publishEditingState)
      void window.pact
        .setComposerEditingState({
          ownerId,
          focused: false,
          editable: false,
          composing: false,
          canUndo: false,
          canRedo: false,
        })
        .catch(() => undefined)
    }
  }, [ownerId, publishEditingState, undo])
  useImperativeHandle(editorRef, () => ({
    focus: () => hostRef.current?.focus(),
    selection,
    select,
    document: () => model.current,
    isComposing: () => composing.current,
    refuseEdit: notifyEditingFailure,
    apply: (next, range, replacements = [], options) => {
      if (composing.current) return false
      try {
        assertComposerEditCapacity(model.current.text, 0, model.current.text.length, next.text)
        const edited = formatComposerLists(model.current, next, replacements, range)
        return commit(edited.document, edited.selection, true, true, undefined, options)
      } catch (error) {
        if (options?.rethrowCapacity) throw error
        notifyEditingFailure(
          error instanceof Error
            ? error.message
            : callbacks.current.t('conversation.composer.draft_kept'),
        )
        return false
      }
    },
  }))
  useLayoutEffect(() => {
    callbacks.current = {
      onChange,
      admitEdit,
      onCursor,
      onKeyDown,
      onSkillOpen,
      onFileMentionOpen,
      onImages,
      onNotice,
      disabled,
      allowPactCommands,
      allowMainMentions,
      t,
    }
  })
  useLayoutEffect(() => {
    if (!hostRef.current) return
    if (model.current.returnedInputOperationId !== value.returnedInputOperationId) {
      // Context settlement must reach an active composition without replacing its native DOM.
      const context = {
        returnedInputOperationId: value.returnedInputOperationId,
        route: value.route,
      }
      model.current = { ...model.current, ...context }
      if (compositionBefore.current)
        compositionBefore.current.document = { ...compositionBefore.current.document, ...context }
      history.current = []
      historyIndex.current = 0
      published.current = undefined
      setHistoryRevision((revision) => revision + 1)
    }
    if (composing.current) return
    if (
      published.current &&
      publishedProject.current === project &&
      sameComposerDocument(value, published.current)
    )
      return
    editFailureNotified.current = false
    pendingFormatting.current = false
    beforeRange.current = undefined
    model.current = value
    history.current = []
    historyIndex.current = 0
    published.current = value
    publishedProject.current = project
    project(value, document.activeElement === hostRef.current ? lastRange.current : undefined)
    setHistoryRevision((revision) => revision + 1)
  }, [value, project])
  useLayoutEffect(() => {
    const range = selectAfterCommit.current
    if (
      range &&
      atoms.every((atom) => atom.host.hasChildNodes()) &&
      !composing.current &&
      hostRef.current?.contains(document.activeElement)
    ) {
      selectAfterCommit.current = undefined
      select(range.start, range.end)
    }
  }, [atoms, select])
  useEffect(() => {
    const host = hostRef.current
    if (!host) return undefined
    const atomOwner = ownedAtoms.current
    const markerOwner = ownedMarkers.current
    const rowOwner = ownedRows.current
    const structural = (
      command: 'break' | 'indent' | 'outdent' | 'backspace' | 'delete',
    ): boolean => {
      if (callbacks.current.disabled || composing.current) return false
      // A known capacity fallback is still a complete editable draft, without list commands.
      if (capacityNotice.current && !listIndex.current) return false
      try {
        const edited = composerListCommand(model.current, selection(), command)
        if (!edited) return false
        commit(edited.document, edited.selection)
        return true
      } catch (error) {
        if (!listIndex.current && command === 'break') {
          replace(selection(), '\n')
          return true
        }
        notifyEditingFailure(
          error instanceof Error
            ? error.message
            : callbacks.current.t('conversation.composer.list_edit_failed_short'),
        )
        return command === 'break'
      }
    }
    const beforeInput = (event: InputEvent): void => {
      if (composing.current || event.isComposing) return
      if (callbacks.current.disabled) {
        event.preventDefault()
        return
      }
      pendingFormatting.current = event.inputType.startsWith('format')
      if (pendingFormatting.current) {
        beforeRange.current = undefined
        if (event.cancelable) {
          event.preventDefault()
          pendingFormatting.current = false
        }
        return
      }
      beforeRange.current = selection()
      if (event.inputType === 'insertText' || event.inputType === 'insertReplacementText') {
        const target = event.getTargetRanges()[0]
        if (target)
          beforeRange.current = {
            start: offsetAt(target.startContainer, target.startOffset, 'start'),
            end: offsetAt(target.endContainer, target.endOffset, 'end'),
          }
        const text =
          typeof event.data === 'string'
            ? event.data
            : event.dataTransfer?.types.includes('text/plain')
              ? event.dataTransfer.getData('text/plain')
              : undefined
        if (event.cancelable && text !== undefined) {
          event.preventDefault()
          replace(beforeRange.current, text)
          beforeRange.current = undefined
          return
        }
      }
      if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
        event.preventDefault()
        undo(event.inputType === 'historyRedo')
        return
      }
      if (event.inputType === 'insertParagraph' || event.inputType === 'insertLineBreak') {
        event.preventDefault()
        if (!structural('break')) replace(selection(), '\n')
        return
      }
      if (event.inputType.startsWith('delete')) {
        const target = event.getTargetRanges()[0]
        let range = target
          ? {
              start: offsetAt(target.startContainer, target.startOffset, 'start'),
              end: offsetAt(target.endContainer, target.endOffset, 'end'),
            }
          : selection()
        if (range.start === range.end)
          range = event.inputType.endsWith('Backward')
            ? { start: Math.max(0, range.start - 1), end: range.end }
            : { start: range.start, end: Math.min(model.current.text.length, range.end + 1) }
        const expandedRange = wholeComposerAtoms(
          model.current,
          range,
          callbacks.current.allowPactCommands,
          callbacks.current.allowMainMentions,
        )
        beforeRange.current = range
        if (event.cancelable) {
          event.preventDefault()
          replace(expandedRange, '')
          return
        }
      }
    }
    const input = (): void => {
      if (callbacks.current.disabled) return
      const formatting = pendingFormatting.current
      pendingFormatting.current = false
      try {
        if (formatting) {
          const observed = readDom().document
          if (
            observed.text !== model.current.text ||
            !sameComposerDocument({ ...model.current, skills: observed.skills }, model.current)
          )
            throw new Error('Formatting changed an input label.')
          project(model.current, selection())
          return
        }
        const next = readDom(
            compositionBefore.current?.range ?? beforeRange.current,
            compositionBefore.current?.document,
          ),
          range = selection()
        if (beforeRange.current) lastRange.current = beforeRange.current
        beforeRange.current = undefined
        if (composing.current) commit(next.document, range, false, false)
        else {
          const edited = formatComposerLists(model.current, next.document, [next.edit], range)
          let repaint = edited.document.text !== next.document.text
          const expectedNonSkillAtoms = collectNonSkillComposerAtoms(edited.document, {
            allowPactCommands: callbacks.current.allowPactCommands,
            allowMainMentions: callbacks.current.allowMainMentions,
          })
          const currentNonSkillAtoms: ComposerAtom[] = []
          for (const atom of ownedAtoms.current.values()) {
            if (!('agentId' in atom) && !('origin' in atom)) currentNonSkillAtoms.push(atom)
          }
          if (currentNonSkillAtoms.length !== expectedNonSkillAtoms.length) {
            repaint = true
          } else {
            for (let i = 0; i < expectedNonSkillAtoms.length; i += 1) {
              const cur = currentNonSkillAtoms[i]!
              const exp = expectedNonSkillAtoms[i]!
              if (
                cur.start !== exp.start ||
                cur.end !== exp.end ||
                composerAtomCanonicalText(cur) !== composerAtomCanonicalText(exp) ||
                ('kind' in cur ? cur.kind : '') !== ('kind' in exp ? exp.kind : '')
              ) {
                repaint = true
                break
              }
            }
          }
          try {
            const index = indexComposerLists(edited.document.text)
            if (
              Boolean(ownedRows.current.size) !== Boolean(index.groups.length) ||
              (index.groups.length > 0 && ownedRows.current.size !== index.rows.length)
            ) {
              repaint = true
            } else if (index.groups.length > 0 || ownedMarkers.current.size > 0) {
              let markerIdx = 0
              const ownedMarkerIter = ownedMarkers.current.values()
              for (const row of index.rows) {
                if (row.group === undefined) continue
                const expectedMarker = edited.document.text.slice(row.start, row.contentStart)
                const nextOwned = ownedMarkerIter.next()
                if (nextOwned.done || nextOwned.value !== expectedMarker) {
                  repaint = true
                  break
                }
                markerIdx += 1
              }
              if (!repaint && markerIdx !== ownedMarkers.current.size) repaint = true
            }
          } catch {
            /* Capacity is handled by the document edit and projection. */
          }
          commit(edited.document, edited.selection, true, repaint)
        }
      } catch (error) {
        beforeRange.current = undefined
        if (!(error instanceof ComposerAdmissionRefused))
          notifyEditingFailure(callbacks.current.t('conversation.composer.apply_edit_failed'))
        project(model.current, lastRange.current)
      }
    }
    const compositionStart = (): void => {
      pendingFormatting.current = false
      compositionBefore.current = { document: model.current, range: selection() }
      composing.current = true
      publishEditingState()
    }
    const compositionEnd = (): void => {
      composing.current = false
      publishEditingState()
      const before = compositionBefore.current
      compositionBefore.current = undefined
      try {
        const next = readDom(before?.range, before?.document),
          range = selection()
        const edited = formatComposerLists(
          before?.document ?? model.current,
          next.document,
          [next.edit],
          range,
        )
        if (!commit(edited.document, edited.selection, true, true, before) && before)
          commit(before.document, before.range, false)
      } catch (error) {
        if (!(error instanceof ComposerAdmissionRefused))
          notifyEditingFailure(
            error instanceof Error
              ? error.message
              : callbacks.current.t('conversation.composer.composition_failed'),
          )
        if (before) commit(before.document, before.range, false)
        else project(model.current, lastRange.current)
      }
    }
    const keyDown = (event: KeyboardEvent): void => {
      if (composing.current || event.isComposing || event.keyCode === 229) return
      let target: Node | null = event.target instanceof Node ? event.target : null
      while (target && target !== host && !ownedAtoms.current.has(target))
        target = target.parentNode
      if (target && ownedAtoms.current.has(target)) {
        if (event.key === 'Enter' || event.key === ' ') return
        const skill = ownedAtoms.current.get(target)!
        const start = offsetAt(target, 0, 'start')
        const current =
          'agentId' in skill || 'origin' in skill
            ? model.current.skills.find(
                (entry) =>
                  entry.id === skill.id && entry.name === skill.name && entry.start === start,
              )
            : collectNonSkillComposerAtoms(model.current, {
                allowPactCommands: callbacks.current.allowPactCommands,
                allowMainMentions: callbacks.current.allowMainMentions,
              }).find(
                (entry) =>
                  'kind' in entry &&
                  'kind' in skill &&
                  entry.kind === skill.kind &&
                  entry.start === start &&
                  (entry.kind !== 'file' || (skill.kind === 'file' && entry.path === skill.path)),
              )
        if (
          current &&
          current.start === start &&
          (event.key === 'Backspace' || event.key === 'Delete')
        ) {
          event.preventDefault()
          const isFile = 'kind' in current && current.kind === 'file'
          const eatSpace = isFile && model.current.text[current.end] === ' ' ? 1 : 0
          replace({ start: current.start, end: current.end + eatSpace }, '')
          return
        }
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault()
        undo(event.shiftKey)
        return
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'y') {
        event.preventDefault()
        undo(true)
        return
      }
      if (event.key === 'Enter' && event.shiftKey) {
        if (event.metaKey || event.ctrlKey) {
          callbacks.current.onKeyDown(event)
          return
        }
        // The native beforeinput line-break event is the sole transaction owner.
        // Handling both keydown and beforeinput would create two items on macOS.
        return
      }
      callbacks.current.onKeyDown(event)
      if (event.defaultPrevented) return
      if (event.key === 'Tab' && structural(event.shiftKey ? 'outdent' : 'indent'))
        event.preventDefault()
      else if (event.key === 'Backspace' && structural('backspace')) event.preventDefault()
      else if (event.key === 'Delete' && structural('delete')) event.preventDefault()
    }
    const cursor = (): void => {
      if (!composing.current) {
        const selected = selection()
        let node: Node | null = window.getSelection()?.anchorNode ?? null
        while (node && node !== host && !ownedMarkers.current.has(node)) node = node.parentNode
        if (node && ownedMarkers.current.has(node) && selected.start === selected.end)
          select(selected.start)
        // A consumed menu key does not move the caret; its keyup must keep the active option.
        if (selected.end !== reportedCursor.current) {
          reportedCursor.current = selected.end
          callbacks.current.onCursor(selected.end)
        }
      }
    }
    const copy = (event: ClipboardEvent): void => {
      const range = wholeComposerAtoms(
        model.current,
        selection(),
        callbacks.current.allowPactCommands,
        callbacks.current.allowMainMentions,
      )
      if (range.start === range.end) return
      event.preventDefault()
      const text = model.current.text.slice(range.start, range.end)
      const skills = model.current.skills
        .filter((skill) => skill.start >= range.start && skill.end <= range.end)
        .map((skill) =>
          Object.assign({}, skill, {
            start: skill.start - range.start,
            end: skill.end - range.start,
          }),
        )
      let metadata: string | undefined
      if (skills.length) {
        metadata = JSON.stringify({
          version: 2,
          encoding: 'sha256-utf16le',
          textLength: text.length,
          digest: composerClipboardDigest(text),
          skills,
        })
        if (encoder.encode(metadata).byteLength > CLIPBOARD_METADATA_BYTES) {
          notifyEditingFailure(callbacks.current.t('conversation.composer.clipboard_capacity'))
          return
        }
      }
      event.clipboardData?.setData('text/plain', text)
      if (metadata) event.clipboardData?.setData(CLIPBOARD_V2_TYPE, metadata)
      if (event.type === 'cut' && !callbacks.current.disabled) replace(range, '')
    }
    const paste = (event: ClipboardEvent): void => {
      if (callbacks.current.disabled) return
      const files = [...(event.clipboardData?.files ?? [])]
      if (files.length && callbacks.current.onImages) {
        event.preventDefault()
        callbacks.current.onImages(files)
        return
      }
      event.preventDefault()
      const text = event.clipboardData?.getData('text/plain') ?? ''
      let skills: ComposerSkillSelection[] = []
      try {
        const raw = event.clipboardData?.getData(CLIPBOARD_V2_TYPE) ?? ''
        if (raw) {
          if (
            raw.length > CLIPBOARD_METADATA_BYTES ||
            encoder.encode(raw).byteLength > CLIPBOARD_METADATA_BYTES
          )
            throw new Error(callbacks.current.t('conversation.composer.clipboard_capacity_short'))
          const fragment: unknown = JSON.parse(raw)
          if (
            fragment &&
            typeof fragment === 'object' &&
            Reflect.get(fragment, 'version') === 2 &&
            Reflect.get(fragment, 'encoding') === 'sha256-utf16le' &&
            Reflect.get(fragment, 'textLength') === text.length &&
            Reflect.get(fragment, 'digest') === composerClipboardDigest(text)
          ) {
            const parsed = composerSkillSelectionsSchema.safeParse(Reflect.get(fragment, 'skills'))
            if (
              parsed.success &&
              parsed.data.every((entry) => text.slice(entry.start, entry.end) === `/${entry.name}`)
            )
              skills = parsed.data
            else throw new Error(callbacks.current.t('conversation.composer.clipboard_mismatch'))
          } else throw new Error(callbacks.current.t('conversation.composer.clipboard_mismatch'))
        }
      } catch (error) {
        notifyEditingFailure(
          error instanceof Error
            ? error.message
            : callbacks.current.t('conversation.composer.clipboard_unreadable'),
        )
        return
      }
      replace(selection(), text, skills)
    }
    const drop = (event: DragEvent): void => {
      if (event.defaultPrevented) return
      if (
        event.dataTransfer?.files.length &&
        callbacks.current.onImages &&
        !callbacks.current.disabled
      ) {
        event.preventDefault()
        callbacks.current.onImages([...event.dataTransfer.files])
        return
      }
      event.preventDefault()
      notifyEditingFailure(callbacks.current.t('conversation.composer.drag_drop_unavailable'))
    }
    const dragStart = (event: DragEvent): void => {
      event.preventDefault()
    }
    host.addEventListener('beforeinput', beforeInput)
    host.addEventListener('input', input)
    host.addEventListener('compositionstart', compositionStart)
    host.addEventListener('compositionend', compositionEnd)
    host.addEventListener('keydown', keyDown)
    host.addEventListener('keyup', cursor)
    host.addEventListener('mouseup', cursor)
    host.addEventListener('copy', copy)
    host.addEventListener('cut', copy)
    host.addEventListener('paste', paste)
    host.addEventListener('drop', drop)
    host.addEventListener('dragstart', dragStart)
    return () => {
      host.removeEventListener('beforeinput', beforeInput)
      host.removeEventListener('input', input)
      host.removeEventListener('compositionstart', compositionStart)
      host.removeEventListener('compositionend', compositionEnd)
      host.removeEventListener('keydown', keyDown)
      host.removeEventListener('keyup', cursor)
      host.removeEventListener('mouseup', cursor)
      host.removeEventListener('copy', copy)
      host.removeEventListener('cut', copy)
      host.removeEventListener('paste', paste)
      host.removeEventListener('drop', drop)
      host.removeEventListener('dragstart', dragStart)
      atomOwner.clear()
      markerOwner.clear()
      rowOwner.clear()
      ownedTailBreak.current = undefined
      listIndex.current = undefined
      history.current = []
    }
  }, [
    commit,
    offsetAt,
    project,
    readDom,
    replace,
    selection,
    select,
    undo,
    publishEditingState,
    notifyEditingFailure,
  ])
  return (
    <>
      <div
        ref={scrollHostRef}
        data-overlayscrollbars-initialize=""
        data-pact-scroll-inset="compact"
        className="min-h-16 max-h-36 min-w-0 flex-1 bg-transparent px-2 py-2"
      >
        <div
          ref={hostRef}
          contentEditable={!disabled}
          suppressContentEditableWarning
          data-placeholder={placeholder}
          data-overlayscrollbars-contents=""
          data-pact-scroll-fallback="y"
          className="pact-composer-editor min-h-16 min-w-0 flex-1 bg-transparent text-composer leading-[1.58] whitespace-pre-wrap break-words text-primary outline-none"
          aria-label={t('conversation.composer.message_aria')}
          aria-disabled={disabled}
          role="combobox"
          tabIndex={0}
          aria-autocomplete="list"
          aria-expanded={expanded}
          aria-controls={controls}
          aria-activedescendant={activeDescendant}
          aria-describedby={describedBy}
          data-history-revision={historyRevision}
        />
      </div>
      {atoms.map((atom) =>
        createPortal(
          'agentId' in atom.token ? (
            <button
              type="button"
              contentEditable={false}
              className="mx-0.5 inline-flex max-w-full items-baseline gap-1.5 rounded-control border border-border/60 bg-surface-muted px-2 py-0.5 align-baseline text-caption font-medium leading-normal text-primary hover:border-border-strong focus-visible:outline-2 focus-visible:outline-focus"
              aria-label={t('conversation.composer.open_skill_aria', {
                agent: agentDisplayName(atom.token.agentId),
                name: atom.token.name,
              })}
              title={t('conversation.composer.open_skill_title', {
                agent: agentDisplayName(atom.token.agentId),
                name: atom.token.name,
              })}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if ('agentId' in atom.token) callbacks.current.onSkillOpen(atom.token)
              }}
            >
              <BookOpen
                aria-hidden="true"
                className="size-3.5 shrink-0 self-center"
                strokeWidth={1.75}
              />
              <span className="min-w-0 break-all">{atom.token.name}</span>
            </button>
          ) : 'origin' in atom.token ? (
            <button
              type="button"
              contentEditable={false}
              data-pact-universal-skill-chip={atom.token.name}
              className="mx-0.5 inline-flex max-w-full cursor-pointer items-baseline gap-1.5 rounded-control border border-focus/35 bg-accent-soft px-2 py-0.5 align-baseline text-caption font-medium leading-normal text-primary hover:border-focus focus-visible:outline-2 focus-visible:outline-focus"
              aria-label={t('conversation.composer.open_universal_skill_aria', {
                name: atom.token.name,
              })}
              title={t('conversation.composer.open_universal_skill_title', {
                name: atom.token.name,
              })}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if ('origin' in atom.token) callbacks.current.onSkillOpen(atom.token)
              }}
            >
              <BookOpen
                aria-hidden="true"
                className="size-3.5 shrink-0 self-center text-focus"
                strokeWidth={1.75}
              />
              <span className="min-w-0 break-all">{atom.token.name}</span>
            </button>
          ) : atom.token.kind === 'file' ? (
            <button
              type="button"
              contentEditable={false}
              data-pact-file-mention={normalizeWorkspaceFilePath(atom.token.path)}
              aria-label={t('conversation.mention.open_file_aria', {
                path: normalizeWorkspaceFilePath(atom.token.path),
              })}
              title={normalizeWorkspaceFilePath(atom.token.path)}
              className="mx-0.5 inline-flex max-w-full cursor-pointer items-baseline gap-0.5 rounded-md border border-border-strong bg-surface-raised px-1.5 py-0.5 align-baseline font-mono text-caption font-medium leading-normal text-primary hover:border-focus focus-visible:outline-2 focus-visible:outline-focus"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                if ('kind' in atom.token && atom.token.kind === 'file') {
                  callbacks.current.onFileMentionOpen?.(normalizeWorkspaceFilePath(atom.token.path))
                }
              }}
            >
              <span aria-hidden="true" className="text-focus">
                @
              </span>
              <span className="min-w-0 truncate">{atom.token.name}</span>
            </button>
          ) : atom.token.kind === 'main' ? (
            <span
              contentEditable={false}
              data-pact-main-mention="true"
              title={t('conversation.role.main_chat')}
              className="mx-0.5 inline-flex max-w-full items-baseline gap-1 rounded-md border border-focus/35 bg-accent-soft px-1.5 py-0.5 align-baseline text-caption font-medium leading-normal text-focus"
            >
              <CornerUpLeft
                aria-hidden="true"
                className="size-3 shrink-0 self-center"
                strokeWidth={1.9}
              />
              <span>{atom.token.token}</span>
            </span>
          ) : (
            <span
              contentEditable={false}
              data-pact-command={atom.token.name}
              title={`Pact · ${atom.token.name}`}
              className="mx-0.5 inline-flex max-w-full items-baseline gap-1.5 rounded-control border border-border/60 bg-surface-muted px-2 py-0.5 align-baseline text-caption font-medium leading-normal text-primary"
            >
              <BookOpen
                aria-hidden="true"
                className="size-3.5 shrink-0 self-center"
                strokeWidth={1.75}
              />
              <span className="min-w-0 break-all">pact:{atom.token.name}</span>
            </span>
          ),
          atom.host,
          atom.key,
        ),
      )}
    </>
  )
}
