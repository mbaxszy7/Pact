import type {
  FileCommentAnchor,
  WorkspaceChangeFilePreview,
  WorkspaceChangeSet,
  WorkspaceFileChange,
} from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

export const PREVIEW_CACHE_MAX_ENTRIES = 48
export const MAX_COMMENT_DRAFTS = 8

export interface WorkspaceChangesCommentOptions {
  commentId?: string | undefined
  sessionId?: string | undefined
  requestId?: string | undefined
  mode?: 'create' | 'edit' | undefined
}

export interface WorkspaceChangesNavigationTarget {
  sessionId: string
  changeSetId: string
  path: string
  revision?: number | undefined
  expectedGeneration?: number | undefined
}

export interface PendingWorkspaceCommentSubmit {
  requestId: string
  body: string
  mode: 'create' | 'edit'
}

export interface WorkspaceCommentDraft {
  draftKey: string
  path: string
  contentHash: string
  draftId: string
  commentId: string
  persisted: boolean
  pendingSubmit?: PendingWorkspaceCommentSubmit | undefined
  anchor: FileCommentAnchor
  quote: string
  body: string
}

export type PendingWorkspaceNavigation =
  | {
      kind: 'internal'
      targetPath: string
      direction: number
      sourceDraftKey: string
      capturedEpoch: number
    }
  | {
      kind: 'external'
      target: WorkspaceChangesNavigationTarget
      sourceDraftKey: string
      capturedEpoch: number
    }

export const FILE_KIND_BADGE = {
  added: {
    code: 'A',
    label: 'Added',
    className: 'bg-diff-added text-diff-added-foreground',
  },
  modified: {
    code: 'M',
    label: 'Modified',
    className: 'bg-status-info-muted text-status-info-foreground',
  },
  deleted: {
    code: 'D',
    label: 'Deleted',
    className: 'bg-diff-removed text-diff-removed-foreground',
  },
  renamed: {
    code: 'R',
    label: 'Renamed',
    className: 'bg-status-warning-muted text-status-warning-foreground',
  },
} as const satisfies Record<
  WorkspaceFileChange['kind'],
  { code: string; label: string; className: string }
>

export function getFileKindBadgeLabel(
  kind: WorkspaceFileChange['kind'],
  t?: I18nRuntime['t'],
): string {
  if (!t) return FILE_KIND_BADGE[kind].label
  const keys = {
    added: 'changes.kind.added',
    modified: 'changes.kind.modified',
    deleted: 'changes.kind.deleted',
    renamed: 'changes.kind.renamed',
  } as const
  return t(keys[kind])
}

export function splitFilePath(path: string): { name: string; directory: string } {
  const normalized = path.replace(/\\/gu, '/')
  const lastSlash = normalized.lastIndexOf('/')
  if (lastSlash === -1) return { name: path, directory: '' }
  return {
    name: normalized.slice(lastSlash + 1),
    directory: normalized.slice(0, lastSlash + 1),
  }
}

export function unavailableMessage(
  reason: Extract<WorkspaceChangeFilePreview, { status: 'unavailable' }>['reason'],
  t?: I18nRuntime['t'],
): string {
  if (t) {
    switch (reason) {
      case 'not_recorded':
        return t('changes.unavailable.not_recorded')
      case 'not_final':
        return t('changes.unavailable.not_final')
      case 'blob_missing':
        return t('changes.unavailable.blob_missing')
      case 'blob_corrupt':
        return t('changes.unavailable.blob_corrupt')
      case 'too_large':
        return t('changes.unavailable.too_large')
      case 'unsupported_encoding':
        return t('changes.unavailable.unsupported_encoding')
      case 'temporary_io':
        return t('changes.unavailable.temporary_io')
    }
  }
  const messages = {
    not_recorded: 'Full file versions weren’t recorded by the agent.',
    not_final: 'This change isn’t finalized yet.',
    blob_missing: 'The saved file version is missing.',
    blob_corrupt: 'The saved file version failed integrity verification.',
    too_large: 'This file version is too large to preview.',
    unsupported_encoding: 'Only UTF-8 text files can be previewed.',
    temporary_io: 'Couldn’t read this saved version. Try again.',
  }
  return messages[reason]
}

export function putBoundedCommentDraft(
  drafts: ReadonlyMap<string, WorkspaceCommentDraft>,
  draftKey: string,
  draft: WorkspaceCommentDraft,
): { next: Map<string, WorkspaceCommentDraft>; evictedBlocked: boolean } {
  const next = new Map(drafts)
  if (next.has(draftKey)) {
    next.delete(draftKey)
    next.set(draftKey, draft)
    return { next, evictedBlocked: false }
  }
  while (next.size >= MAX_COMMENT_DRAFTS) {
    let emptyKey: string | undefined
    for (const [key, entry] of next) {
      if (entry.body.trim().length === 0) {
        emptyKey = key
        break
      }
    }
    if (emptyKey === undefined) {
      return { next: new Map(drafts), evictedBlocked: true }
    }
    next.delete(emptyKey)
  }
  next.set(draftKey, draft)
  return { next, evictedBlocked: false }
}

export function isWorkspaceFileUndone(
  file: Pick<WorkspaceFileChange, 'path' | 'undone' | 'undoStrategy'> | undefined,
  changeSet: WorkspaceChangeSet | undefined,
  locallyUndonePaths: ReadonlySet<string>,
  revision: number,
  path: string,
): boolean {
  if (file?.undone) return true
  if (locallyUndonePaths.has(`${revision}:${path}`)) return true
  if (changeSet?.state === 'undone' && file?.undoStrategy !== 'unavailable') return true
  return false
}

export function putBoundedPreviewCache<T>(
  cache: ReadonlyMap<string, T>,
  key: string,
  entry: T,
): Map<string, T> {
  const next = new Map(cache)
  next.delete(key)
  next.set(key, entry)
  while (next.size > PREVIEW_CACHE_MAX_ENTRIES) {
    const oldest = next.keys().next().value
    if (oldest === undefined) break
    next.delete(oldest)
  }
  return next
}
