import {
  AlertTriangle,
  BookOpen,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileText,
  FolderOpen,
  Globe,
  Info,
  LoaderCircle,
  Plus,
  Trash2,
  X,
} from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'

import {
  universalSkillNameSchema,
  type UniversalSkill,
  type UniversalSkillDocument,
  type UniversalSkillImportReview,
  type UniversalSkillScope,
  type UniversalSkillStaticFinding,
} from '@pact/contracts'

import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'

type AddTab = 'local' | 'blank' | 'github'

export type SkillModalState =
  | {
      readonly kind: 'preview'
      readonly skill: UniversalSkill
      readonly readOnly?: boolean | undefined
    }
  | {
      readonly kind: 'add'
      readonly targetScope: UniversalSkillScope
    }

interface SkillModalProps {
  state: SkillModalState
  projectId?: string | undefined
  sessionId?: string | undefined
  targetHostKey?: string | undefined
  onClose: () => void
  onChanged: () => void
}

function SkillDescriptionBlock({ description }: { description: string }): React.JSX.Element | null {
  const { t } = useI18n()
  const [expanded, setExpanded] = useState(false)
  const [isTruncated, setIsTruncated] = useState(false)
  const textRef = useRef<HTMLParagraphElement | null>(null)

  useEffect(() => {
    const node = textRef.current
    if (!description.trim() || !node || expanded || typeof ResizeObserver === 'undefined')
      return undefined
    const measure = (): void => {
      setIsTruncated(node.scrollHeight > node.clientHeight + 1)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [description, expanded])

  if (!description.trim()) return null
  const showToggle = expanded || isTruncated
  return (
    <div className="space-y-1.5">
      <p
        ref={textRef}
        className={`text-[13px] leading-relaxed text-secondary ${expanded ? '' : 'line-clamp-3'}`}
      >
        {description}
      </p>
      {showToggle ? (
        <button
          type="button"
          onClick={() => setExpanded((current) => !current)}
          className="inline-flex cursor-pointer items-center gap-1 text-[11.5px] font-medium text-focus transition-colors hover:underline focus-visible:outline-2 focus-visible:outline-focus"
        >
          {expanded ? (
            <>
              <span>{t('skills.modal.description_less')}</span>
              <ChevronUp aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
            </>
          ) : (
            <>
              <span>{t('skills.modal.description_more')}</span>
              <ChevronDown aria-hidden="true" className="size-3.5" strokeWidth={1.85} />
            </>
          )}
        </button>
      ) : null}
    </div>
  )
}

function FindingList({
  findings,
}: {
  findings: readonly UniversalSkillStaticFinding[]
}): React.JSX.Element | null {
  const { t } = useI18n()
  if (findings.length === 0) return null
  return (
    <div className="rounded-control border border-border bg-surface-muted/70 px-3.5 py-3">
      <div className="text-caption font-medium text-primary">
        {t('skills.modal.findings_heading')}
      </div>
      <ul className="mt-2 space-y-1.5">
        {findings.map((finding, index) => {
          const tone =
            finding.severity === 'blocking'
              ? 'bg-danger-muted text-danger'
              : finding.severity === 'warning'
                ? 'bg-status-warning-muted text-status-warning-foreground'
                : 'bg-status-info-muted text-status-info-foreground'
          const label =
            finding.severity === 'blocking'
              ? t('skills.modal.finding_blocking')
              : finding.severity === 'warning'
                ? t('skills.modal.finding_warning')
                : t('skills.modal.finding_info')
          return (
            <li
              key={`${finding.code}-${finding.file ?? ''}-${finding.line ?? index}`}
              className="flex items-start gap-2 text-caption leading-snug text-secondary"
            >
              <span
                className={`mt-0.5 shrink-0 rounded-pill px-1.5 py-0.5 text-[10.5px] font-medium ${tone}`}
              >
                {label}
              </span>
              <span className="min-w-0 flex-1 break-words">
                {finding.file ? (
                  <code className="mr-1 font-mono text-[11px] text-primary">
                    {finding.file}
                    {finding.line ? `:${finding.line}` : ''}
                  </code>
                ) : null}
                {finding.message}
              </span>
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function SkillFileViewerCard({
  files,
  activeFile,
  onSelectFile,
  loading,
  error,
  binaryBytes,
  content,
  maxHeightClass = 'max-h-[360px]',
}: {
  files: readonly string[]
  activeFile: string
  onSelectFile: (filePath: string) => void
  loading: boolean
  error?: string | undefined
  binaryBytes?: number | undefined
  content?: string | undefined
  maxHeightClass?: string | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const [copiedKey, setCopiedKey] = useState<string | undefined>()
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const canCopy = !loading && !error && binaryBytes === undefined && typeof content === 'string'
  const currentCopyKey = canCopy ? `${activeFile}\0${content}` : undefined
  const copied = currentCopyKey !== undefined && copiedKey === currentCopyKey

  const handleCopy = (): void => {
    if (
      !canCopy ||
      currentCopyKey === undefined ||
      typeof navigator === 'undefined' ||
      !navigator.clipboard
    )
      return
    void navigator.clipboard.writeText(content).then(
      () => {
        setCopiedKey(currentCopyKey)
        if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
        copyTimerRef.current = setTimeout(() => setCopiedKey(undefined), 1800)
        return undefined
      },
      () => undefined,
    )
  }

  return (
    <div className="overflow-hidden rounded-card border border-code-border bg-code-block-surface">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-code-border bg-surface-muted/70 px-3 py-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1" role="tablist">
          {files.map((filePath) => {
            const selected = filePath === activeFile
            return (
              <button
                key={filePath}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => onSelectFile(filePath)}
                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-[7px] border px-2.5 py-1 font-mono text-[11.5px] transition-colors focus-visible:outline-2 focus-visible:outline-focus ${
                  selected
                    ? 'border-focus/50 bg-accent-soft font-medium text-focus'
                    : 'border-transparent bg-transparent text-secondary hover:bg-row-hover hover:text-primary'
                }`}
              >
                <FileText aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.8} />
                <span className="truncate">{filePath}</span>
              </button>
            )
          })}
        </div>
        {canCopy ? (
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-[7px] border border-border bg-surface-raised px-2 text-[11.5px] font-medium text-secondary transition-colors hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
          >
            {copied ? (
              <Check
                aria-hidden="true"
                className="size-3 text-status-ready-foreground"
                strokeWidth={2}
              />
            ) : (
              <Copy aria-hidden="true" className="size-3" strokeWidth={1.8} />
            )}
            <span>
              {copied ? t('message.preview.copied_code') : t('message.preview.copy_code')}
            </span>
          </button>
        ) : null}
      </div>

      {loading ? (
        <div className="flex min-h-[160px] items-center justify-center gap-2 px-4 py-8 text-caption text-tertiary">
          <LoaderCircle aria-hidden="true" className="session-activity-spin size-3.5 text-focus" />
          <span>{t('skills.modal.loading_file')}</span>
        </div>
      ) : error ? (
        <div className="p-4">
          <p
            role="alert"
            className="rounded-control border border-danger/30 bg-danger-muted/60 px-3.5 py-2.5 text-caption text-status-danger-foreground"
          >
            {error}
          </p>
        </div>
      ) : binaryBytes !== undefined ? (
        <div className="flex min-h-[140px] items-center justify-center px-4 py-6 text-center text-caption text-tertiary">
          {t('skills.modal.binary_file_preview', { bytes: binaryBytes })}
        </div>
      ) : typeof content === 'string' ? (
        <ScrollArea inset="compact" className={maxHeightClass}>
          <pre className="m-0 px-4 py-3.5 font-mono text-[12.5px] leading-[1.6] whitespace-pre-wrap break-words text-code-foreground">
            {content}
          </pre>
        </ScrollArea>
      ) : null}
    </div>
  )
}

function SkillImportReviewBody({
  review,
  activeFile,
  fileLoading,
  fileError,
  fileText,
  hasBlockingFindings,
  reviewConfirmed,
  busy,
  onSelectFile,
  onReviewConfirmedChange,
  secondaryActionLabel,
  onSecondaryAction,
}: {
  review: UniversalSkillImportReview
  activeFile: string
  fileLoading: boolean
  fileError?: string | undefined
  fileText:
    | { readonly isText: boolean; readonly content: string; readonly sizeBytes: number }
    | undefined
  hasBlockingFindings: boolean
  reviewConfirmed: boolean
  busy: boolean
  onSelectFile: (filePath: string) => void
  onReviewConfirmedChange: (checked: boolean) => void
  secondaryActionLabel: string
  onSecondaryAction: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3 rounded-card border border-border bg-surface/65 p-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-mono text-[14px] font-semibold text-primary">{review.name}</span>
            {review.sourceRepo && review.sourceCommit ? (
              <span className="rounded-pill border border-border bg-surface-muted px-2 py-0.5 font-mono text-[11px] text-secondary">
                {t('skills.modal.github_pinned_commit', {
                  repo: review.sourceRepo,
                  commit: review.sourceCommit.slice(0, 7),
                })}
              </span>
            ) : null}
          </div>
          <SkillDescriptionBlock description={review.description} />
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={onSecondaryAction}
          className="h-7 shrink-0 cursor-pointer rounded-control border border-border bg-surface-raised px-2.5 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
        >
          {secondaryActionLabel}
        </button>
      </div>

      {review.conflictExists ? (
        <p
          role="alert"
          className="rounded-control border border-danger/30 bg-danger-muted/60 px-3.5 py-2.5 text-caption text-status-danger-foreground"
        >
          {t('skills.modal.conflict_notice', { name: review.name })}
        </p>
      ) : null}

      {review.hasScripts ? (
        <div className="flex items-start gap-2.5 rounded-control border border-status-warning/25 bg-status-warning-muted px-3.5 py-2.5 text-caption leading-relaxed text-status-warning-foreground">
          <AlertTriangle
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0"
            strokeWidth={1.85}
          />
          <span>{t('skills.modal.scripts_notice')}</span>
        </div>
      ) : null}

      <FindingList findings={review.findings} />

      <SkillFileViewerCard
        files={review.files}
        activeFile={activeFile}
        onSelectFile={onSelectFile}
        loading={fileLoading}
        error={fileError}
        binaryBytes={fileText && !fileText.isText ? fileText.sizeBytes : undefined}
        content={fileError ? undefined : (fileText?.content ?? review.skillMarkdown)}
        maxHeightClass="max-h-[260px]"
      />

      {!review.conflictExists && !hasBlockingFindings ? (
        <label className="flex cursor-pointer items-start gap-2.5 rounded-control border border-border bg-surface px-3.5 py-3 text-caption leading-snug text-primary transition-colors hover:border-border-strong">
          <input
            type="checkbox"
            checked={reviewConfirmed}
            disabled={busy}
            onChange={(event) => onReviewConfirmedChange(event.target.checked)}
            className="mt-0.5 size-4 shrink-0 accent-[var(--color-focus)]"
          />
          <span>{t('skills.modal.review_confirm_checkbox')}</span>
        </label>
      ) : null}
    </div>
  )
}

export function SkillModal({
  state,
  projectId,
  sessionId,
  targetHostKey,
  onClose,
  onChanged,
}: SkillModalProps): React.JSX.Element {
  const { t } = useI18n()

  // Preview state
  const [activeFile, setActiveFile] = useState('SKILL.md')
  const [previewDoc, setPreviewDoc] = useState<UniversalSkillDocument | undefined>()
  const [previewLoading, setPreviewLoading] = useState(state.kind === 'preview')
  const [previewError, setPreviewError] = useState<string | undefined>()
  const [approving, setApproving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [actionError, setActionError] = useState<string | undefined>()
  const activePreviewRequestRef = useRef<string | undefined>(undefined)

  // Add state
  const [addTab, setAddTab] = useState<AddTab>('local')
  const [inspectingLocal, setInspectingLocal] = useState(false)
  const [inspectingRemote, setInspectingRemote] = useState(false)
  const [importReview, setImportReview] = useState<UniversalSkillImportReview | undefined>()
  const [importFileTab, setImportFileTab] = useState('SKILL.md')
  const [importFileText, setImportFileText] = useState<
    { readonly isText: boolean; readonly content: string; readonly sizeBytes: number } | undefined
  >()
  const [importFileLoading, setImportFileLoading] = useState(false)
  const [importFileError, setImportFileError] = useState<string | undefined>()
  const [reviewConfirmed, setReviewConfirmed] = useState(false)
  const [installing, setInstalling] = useState(false)
  const activeReviewIdRef = useRef<string | undefined>(undefined)
  const mountedRef = useRef(true)
  const addTabRef = useRef<AddTab>('local')
  const inspectSeqRef = useRef(0)
  const fileSeqRef = useRef(0)

  // Blank template state (never pre-filled)
  const [blankName, setBlankName] = useState('')
  const [blankDescription, setBlankDescription] = useState('')
  const [blankBody, setBlankBody] = useState('')
  const [creatingBlank, setCreatingBlank] = useState(false)
  const [githubUrl, setGithubUrl] = useState('')

  const ownerPayload = {
    ...(projectId ? { projectId } : {}),
    ...(sessionId ? { sessionId } : {}),
  }

  const modalBusy = approving || deleting || installing || creatingBlank

  const discardActiveReview = useCallback(async () => {
    fileSeqRef.current += 1
    setImportFileLoading(false)
    setImportFileError(undefined)
    setImportFileTab('SKILL.md')
    const reviewId = activeReviewIdRef.current
    if (!reviewId) return
    activeReviewIdRef.current = undefined
    setImportReview(undefined)
    setImportFileText(undefined)
    setReviewConfirmed(false)
    await window.pact?.discardSkillImportReview({ reviewId }).catch(() => undefined)
  }, [])

  const handleClose = useCallback(() => {
    if (modalBusy) return
    void discardActiveReview()
    onClose()
  }, [discardActiveReview, modalBusy, onClose])

  // Escape key dismissal
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        handleClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [handleClose])

  // Cleanup active import review on unmount
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      inspectSeqRef.current += 1
      fileSeqRef.current += 1
      const reviewId = activeReviewIdRef.current
      if (reviewId) {
        activeReviewIdRef.current = undefined
        void window.pact?.discardSkillImportReview({ reviewId }).catch(() => undefined)
      }
    }
  }, [])

  // Fetch preview file when in preview mode (pinned to the reviewed skill's contentHash)
  const previewSkillScope = state.kind === 'preview' ? state.skill.scope : undefined
  const previewSkillName = state.kind === 'preview' ? state.skill.name : undefined
  const previewSkillHash = state.kind === 'preview' ? state.skill.contentHash : undefined
  useEffect(() => {
    if (state.kind !== 'preview' || !previewSkillScope || !previewSkillName) return undefined
    let cancelled = false
    const requestId = crypto.randomUUID()
    activePreviewRequestRef.current = requestId
    void (async () => {
      try {
        const result = await window.pact?.readUniversalSkillPreview({
          scope: previewSkillScope,
          name: previewSkillName,
          activeFile,
          requestId,
          ...(previewSkillHash ? { expectedContentHash: previewSkillHash } : {}),
          ...(projectId ? { projectId } : {}),
          ...(sessionId ? { sessionId } : {}),
          ...(targetHostKey ? { targetHostKey } : {}),
        })
        if (cancelled) return
        if (!result) {
          setPreviewError(t('skills.load_error'))
        } else if (!result.ok) {
          setPreviewError(result.error.message)
        } else {
          setPreviewDoc(result.value)
          setPreviewError(undefined)
        }
      } catch (error) {
        if (!cancelled) {
          setPreviewError(error instanceof Error ? error.message : t('skills.load_error'))
        }
      } finally {
        if (!cancelled) {
          setPreviewLoading(false)
        }
      }
    })()
    return () => {
      cancelled = true
      if (activePreviewRequestRef.current === requestId) {
        activePreviewRequestRef.current = undefined
        void window.pact?.cancelSkillDocument(requestId).catch(() => undefined)
      }
    }
  }, [
    activeFile,
    previewSkillHash,
    previewSkillName,
    previewSkillScope,
    projectId,
    sessionId,
    state.kind,
    t,
    targetHostKey,
  ])

  // Load non-SKILL.md file from frozen import review snapshot
  const selectImportFile = async (relativePath: string): Promise<void> => {
    if (!importReview) return
    const seq = ++fileSeqRef.current
    setImportFileTab(relativePath)
    setImportFileError(undefined)
    if (relativePath === 'SKILL.md') {
      setImportFileLoading(false)
      setImportFileText({
        isText: true,
        content: importReview.skillMarkdown,
        sizeBytes: new TextEncoder().encode(importReview.skillMarkdown).byteLength,
      })
      return
    }
    setImportFileLoading(true)
    setImportFileText(undefined)
    setActionError(undefined)
    try {
      const result = await window.pact?.readSkillImportReviewFile({
        reviewId: importReview.reviewId,
        relativePath,
      })
      if (!mountedRef.current || fileSeqRef.current !== seq) return
      if (!result) {
        setImportFileError(t('skills.load_error'))
      } else if (!result.ok) {
        setImportFileError(result.error.message)
      } else {
        setImportFileError(undefined)
        setImportFileText({
          isText: result.value.isText,
          content: result.value.content,
          sizeBytes: result.value.sizeBytes,
        })
      }
    } catch (error) {
      if (mountedRef.current && fileSeqRef.current === seq) {
        setImportFileError(error instanceof Error ? error.message : t('skills.load_error'))
      }
    } finally {
      if (mountedRef.current && fileSeqRef.current === seq) {
        setImportFileLoading(false)
      }
    }
  }

  const handlePickLocalFolder = async (): Promise<void> => {
    if (state.kind !== 'add') return
    const seq = ++inspectSeqRef.current
    setActionError(undefined)
    setInspectingLocal(true)
    try {
      await discardActiveReview()
      const result = await window.pact?.pickAndInspectLocalSkillDirectory({
        targetScope: state.targetScope,
        ...ownerPayload,
      })
      const stale =
        !mountedRef.current || inspectSeqRef.current !== seq || addTabRef.current !== 'local'
      if (stale) {
        if (result?.ok && !result.value.canceled) {
          void window.pact
            ?.discardSkillImportReview({ reviewId: result.value.reviewId })
            .catch(() => undefined)
        }
        return
      }
      if (!result) {
        setActionError(t('skills.load_error'))
        return
      }
      if (!result.ok) {
        setActionError(result.error.message)
        return
      }
      if (result.value.canceled) return
      activeReviewIdRef.current = result.value.reviewId
      setImportReview(result.value)
      setImportFileLoading(false)
      setImportFileTab('SKILL.md')
      setImportFileText({
        isText: true,
        content: result.value.skillMarkdown,
        sizeBytes: new TextEncoder().encode(result.value.skillMarkdown).byteLength,
      })
      setReviewConfirmed(false)
    } catch (error) {
      if (mountedRef.current && inspectSeqRef.current === seq) {
        setActionError(error instanceof Error ? error.message : t('skills.load_error'))
      }
    } finally {
      if (mountedRef.current && inspectSeqRef.current === seq) {
        setInspectingLocal(false)
      }
    }
  }

  const handleInspectRemoteUrl = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (state.kind !== 'add') return
    const trimmed = githubUrl.trim()
    if (!trimmed) return
    const seq = ++inspectSeqRef.current
    setActionError(undefined)
    setInspectingRemote(true)
    try {
      await discardActiveReview()
      const result = await window.pact?.inspectRemoteSkillUrl({
        targetScope: state.targetScope,
        url: trimmed,
        ...ownerPayload,
      })
      const stale =
        !mountedRef.current || inspectSeqRef.current !== seq || addTabRef.current !== 'github'
      if (stale) {
        if (result?.ok) {
          void window.pact
            ?.discardSkillImportReview({ reviewId: result.value.reviewId })
            .catch(() => undefined)
        }
        return
      }
      if (!result) {
        setActionError(t('skills.load_error'))
        return
      }
      if (!result.ok) {
        setActionError(result.error.message)
        return
      }
      activeReviewIdRef.current = result.value.reviewId
      setImportReview(result.value)
      setImportFileLoading(false)
      setImportFileTab('SKILL.md')
      setImportFileText({
        isText: true,
        content: result.value.skillMarkdown,
        sizeBytes: new TextEncoder().encode(result.value.skillMarkdown).byteLength,
      })
      setReviewConfirmed(false)
    } catch (error) {
      if (mountedRef.current && inspectSeqRef.current === seq) {
        setActionError(error instanceof Error ? error.message : t('skills.load_error'))
      }
    } finally {
      if (mountedRef.current && inspectSeqRef.current === seq) {
        setInspectingRemote(false)
      }
    }
  }

  const handleInstallReviewed = async (): Promise<void> => {
    if (state.kind !== 'add' || !importReview) return
    setInstalling(true)
    setActionError(undefined)
    try {
      const result = await window.pact?.installReviewedSkill({
        reviewId: importReview.reviewId,
        targetScope: state.targetScope,
        ...ownerPayload,
      })
      if (!result) {
        setActionError(t('skills.load_error'))
        return
      }
      if (!result.ok) {
        setActionError(result.error.message)
        return
      }
      activeReviewIdRef.current = undefined
      setImportReview(undefined)
      onChanged()
      onClose()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('skills.load_error'))
    } finally {
      setInstalling(false)
    }
  }

  const handleCreateBlank = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault()
    if (state.kind !== 'add') return
    const trimmedName = blankName.trim().toLowerCase()
    const trimmedDesc = blankDescription.trim()
    const trimmedBody = blankBody.trim()
    if (!universalSkillNameSchema.safeParse(trimmedName).success || !trimmedDesc || !trimmedBody) {
      setActionError(t('skills.modal.err_required_fields'))
      return
    }
    setCreatingBlank(true)
    setActionError(undefined)
    try {
      const result = await window.pact?.createBlankUniversalSkill({
        scope: state.targetScope,
        name: trimmedName,
        description: trimmedDesc,
        body: trimmedBody,
        ...ownerPayload,
      })
      if (!result) {
        setActionError(t('skills.load_error'))
        return
      }
      if (!result.ok) {
        setActionError(result.error.message)
        return
      }
      onChanged()
      onClose()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('skills.load_error'))
    } finally {
      setCreatingBlank(false)
    }
  }

  const handleApprove = async (): Promise<void> => {
    if (state.kind !== 'preview' || !previewDoc || previewError) return
    setApproving(true)
    setActionError(undefined)
    try {
      const result = await window.pact?.approveUniversalSkill({
        scope: state.skill.scope,
        name: state.skill.name,
        expectedContentHash: state.skill.contentHash,
        ...ownerPayload,
      })
      if (!result) {
        setActionError(t('skills.load_error'))
        return
      }
      if (!result.ok) {
        setActionError(result.error.message)
        return
      }
      onChanged()
      onClose()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('skills.load_error'))
    } finally {
      setApproving(false)
    }
  }

  const handleDelete = async (): Promise<void> => {
    if (state.kind !== 'preview') return
    setDeleting(true)
    setActionError(undefined)
    try {
      const result = await window.pact?.deleteUniversalSkill({
        scope: state.skill.scope,
        name: state.skill.name,
        expectedContentHash: state.skill.contentHash,
        ...ownerPayload,
      })
      if (!result) {
        setActionError(t('skills.load_error'))
        return
      }
      if (!result.ok) {
        setActionError(result.error.message)
        return
      }
      onChanged()
      onClose()
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('skills.load_error'))
    } finally {
      setDeleting(false)
    }
  }

  const hasBlockingImportFindings = Boolean(
    importReview?.findings.some((finding) => finding.severity === 'blocking'),
  )
  const canInstallReview = Boolean(
    importReview &&
    !importReview.conflictExists &&
    !hasBlockingImportFindings &&
    reviewConfirmed &&
    !installing,
  )

  const previewableFiles =
    state.kind === 'preview'
      ? (previewDoc?.files ?? state.skill.files).filter(
          (filePath) =>
            filePath === 'SKILL.md' ||
            filePath.startsWith('references/') ||
            filePath.startsWith('scripts/'),
        )
      : []

  const modal = (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <button
        type="button"
        tabIndex={-1}
        aria-hidden="true"
        disabled={modalBusy}
        onClick={handleClose}
        className="fixed inset-0 cursor-default bg-black/45 backdrop-blur-[2px]"
      />
      <dialog
        open
        aria-modal="true"
        aria-label={
          state.kind === 'preview'
            ? state.skill.name
            : state.targetScope === 'project'
              ? t('skills.modal.add_title_project')
              : t('skills.modal.add_title_global')
        }
        data-pact-skill-modal={state.kind}
        className="relative z-10 m-0 flex max-h-[85vh] w-[min(42rem,calc(100vw-2rem))] flex-col overflow-hidden rounded-panel border border-border-strong bg-surface-raised p-0 text-left text-primary shadow-dialog"
      >
        {/* Header */}
        <header className="flex items-start justify-between gap-3 border-b border-border px-6 py-4">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="grid size-8 shrink-0 place-items-center rounded-[10px] border border-border bg-surface-muted text-secondary">
              <BookOpen aria-hidden="true" className="size-4" strokeWidth={1.8} />
            </span>
            <div className="min-w-0 flex-1">
              {state.kind === 'preview' ? (
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="truncate font-mono text-[15px] font-semibold tracking-[-0.01em] text-primary">
                    {state.skill.name}
                  </h2>
                  <span className="rounded-pill border border-border bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-secondary">
                    {state.skill.scope === 'project'
                      ? t('skills.modal.scope_project')
                      : t('skills.modal.scope_global')}
                  </span>
                  {!state.skill.approved ? (
                    <span className="rounded-pill bg-status-warning-muted px-2 py-0.5 text-[11px] font-medium text-status-warning-foreground">
                      {t('skills.review_needed')}
                    </span>
                  ) : null}
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[15px] font-semibold tracking-[-0.01em] text-primary">
                    {state.targetScope === 'project'
                      ? t('skills.modal.add_title_project')
                      : t('skills.modal.add_title_global')}
                  </h2>
                  <span className="rounded-pill border border-border bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-secondary">
                    {state.targetScope === 'project'
                      ? t('skills.modal.scope_project')
                      : t('skills.modal.scope_global')}
                  </span>
                </div>
              )}
            </div>
          </div>
          <button
            type="button"
            disabled={modalBusy}
            onClick={handleClose}
            aria-label={t('skills.modal.close_aria')}
            className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-control text-tertiary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.85} />
          </button>
        </header>

        {/* Body — padding sits inside the viewport child so OverlayScrollbars never clears it */}
        <ScrollArea axis="y" inset="compact" className="min-h-0 flex-1">
          <div className="px-6 py-5">
            {state.kind === 'preview' ? (
              <div className="flex flex-col gap-4">
                {state.skill.description ? (
                  <SkillDescriptionBlock description={state.skill.description} />
                ) : null}

                {(previewDoc?.hasScripts ?? state.skill.hasScripts) ? (
                  <div className="flex items-start gap-2.5 rounded-control border border-status-warning/25 bg-status-warning-muted px-3.5 py-2.5 text-caption leading-relaxed text-status-warning-foreground">
                    <AlertTriangle
                      aria-hidden="true"
                      className="mt-0.5 size-3.5 shrink-0"
                      strokeWidth={1.85}
                    />
                    <span>{t('skills.modal.scripts_notice')}</span>
                  </div>
                ) : null}

                {previewDoc ? <FindingList findings={previewDoc.findings} /> : null}

                <SkillFileViewerCard
                  files={previewableFiles}
                  activeFile={activeFile}
                  onSelectFile={(filePath) => {
                    if (filePath !== activeFile) {
                      setPreviewLoading(true)
                      setPreviewError(undefined)
                      setActiveFile(filePath)
                    }
                  }}
                  loading={previewLoading}
                  error={previewError}
                  content={previewDoc?.content}
                  maxHeightClass="max-h-[380px]"
                />

                {confirmDelete ? (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-control border border-danger/30 bg-danger-muted/65 px-3.5 py-3 text-caption text-status-danger-foreground">
                    <span>
                      {t('skills.modal.delete_confirm_prompt', { name: state.skill.name })}
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={deleting}
                        onClick={() => setConfirmDelete(false)}
                        className="h-7 cursor-pointer rounded-control border border-border bg-surface-raised px-2.5 text-caption font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        type="button"
                        disabled={deleting}
                        onClick={() => void handleDelete()}
                        className="h-7 cursor-pointer rounded-control bg-danger px-2.5 text-caption font-medium text-inverse hover:opacity-90 focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
                      >
                        {deleting
                          ? t('skills.modal.deleting')
                          : t('skills.modal.delete_confirm_action')}
                      </button>
                    </div>
                  </div>
                ) : null}

                {actionError ? (
                  <p
                    role="alert"
                    className="rounded-control border border-danger/30 bg-danger-muted/60 px-3.5 py-2.5 text-caption text-status-danger-foreground"
                  >
                    {actionError}
                  </p>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-col gap-5">
                {/* Mode tabs */}
                <div
                  className="grid grid-cols-3 gap-1 rounded-[10px] border border-border bg-surface p-1"
                  role="tablist"
                >
                  {(
                    [
                      { id: 'local', label: t('skills.modal.tab_local'), icon: FolderOpen },
                      { id: 'blank', label: t('skills.modal.tab_blank'), icon: FileText },
                      { id: 'github', label: t('skills.modal.tab_github'), icon: Globe },
                    ] as const
                  ).map((tab) => {
                    const Icon = tab.icon
                    const selected = addTab === tab.id
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        disabled={modalBusy}
                        onClick={() => {
                          if (!modalBusy && tab.id !== addTab) {
                            addTabRef.current = tab.id
                            inspectSeqRef.current += 1
                            fileSeqRef.current += 1
                            setInspectingLocal(false)
                            setInspectingRemote(false)
                            setImportFileLoading(false)
                            setImportFileError(undefined)
                            void discardActiveReview()
                            setActionError(undefined)
                            setAddTab(tab.id)
                          }
                        }}
                        className={`inline-flex h-8 cursor-pointer items-center justify-center gap-1.5 rounded-[7px] px-3 text-caption font-medium transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50 ${
                          selected
                            ? 'bg-surface-raised text-primary shadow-xs ring-1 ring-border'
                            : 'text-secondary hover:bg-row-hover hover:text-primary'
                        }`}
                      >
                        <Icon aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={1.8} />
                        <span className="truncate">{tab.label}</span>
                      </button>
                    )
                  })}
                </div>

                {state.targetScope === 'project' ? (
                  <div className="flex items-start gap-2.5 rounded-control border border-border bg-surface-muted/70 px-3.5 py-2.5 text-caption leading-relaxed text-secondary">
                    <Info
                      aria-hidden="true"
                      className="mt-0.5 size-3.5 shrink-0 text-tertiary"
                      strokeWidth={1.8}
                    />
                    <span>{t('skills.modal.project_worktree_notice')}</span>
                  </div>
                ) : null}

                {addTab === 'local' ? (
                  !importReview ? (
                    <div className="flex flex-col items-center justify-center gap-3.5 rounded-card border border-dashed border-border-strong bg-surface/65 px-6 py-9 text-center">
                      <span className="grid size-11 place-items-center rounded-xl border border-border bg-surface-raised text-secondary shadow-xs">
                        <FolderOpen aria-hidden="true" className="size-5" strokeWidth={1.65} />
                      </span>
                      <p className="max-w-[44ch] text-[13px] leading-relaxed text-secondary">
                        {t('skills.modal.local_hint')}
                      </p>
                      <button
                        type="button"
                        disabled={inspectingLocal}
                        onClick={() => void handlePickLocalFolder()}
                        className="pact-pressable inline-flex h-9 cursor-pointer items-center gap-2 rounded-control border border-border-strong bg-surface-raised px-4 text-caption font-medium text-primary shadow-xs transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {inspectingLocal ? (
                          <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                        ) : (
                          <FolderOpen aria-hidden="true" className="size-3.5" strokeWidth={1.8} />
                        )}
                        <span>
                          {inspectingLocal
                            ? t('skills.modal.local_inspecting')
                            : t('skills.modal.local_choose_folder')}
                        </span>
                      </button>
                    </div>
                  ) : (
                    <SkillImportReviewBody
                      review={importReview}
                      activeFile={importFileTab}
                      fileLoading={importFileLoading}
                      fileError={importFileError}
                      fileText={importFileText}
                      hasBlockingFindings={hasBlockingImportFindings}
                      reviewConfirmed={reviewConfirmed}
                      busy={inspectingLocal || installing}
                      onSelectFile={(filePath) => void selectImportFile(filePath)}
                      onReviewConfirmedChange={setReviewConfirmed}
                      secondaryActionLabel={t('skills.modal.local_choose_another')}
                      onSecondaryAction={() => void handlePickLocalFolder()}
                    />
                  )
                ) : addTab === 'blank' ? (
                  <form
                    id="pact-blank-skill-form"
                    className="space-y-4"
                    onSubmit={(event) => void handleCreateBlank(event)}
                  >
                    <label className="block">
                      <span className="block text-caption font-medium text-primary">
                        {t('skills.modal.blank_name')}
                      </span>
                      <span className="mt-1.5 flex h-9 items-center overflow-hidden rounded-control border border-border-strong/80 bg-surface transition-colors hover:border-border-strong focus-within:border-focus focus-within:ring-2 focus-within:ring-accent-soft">
                        <span
                          aria-hidden="true"
                          className="select-none pl-3 pr-1 font-mono text-[13px] text-tertiary"
                        >
                          /
                        </span>
                        <input
                          type="text"
                          value={blankName}
                          disabled={creatingBlank}
                          placeholder={t('skills.modal.blank_name_placeholder')}
                          onChange={(event) => {
                            setBlankName(event.target.value)
                            if (actionError) setActionError(undefined)
                          }}
                          className="h-full min-w-0 flex-1 bg-transparent pr-3 font-mono text-[13px] text-primary placeholder:text-tertiary/75 outline-none"
                        />
                      </span>
                      <span className="mt-1.5 block text-[11.5px] font-normal text-tertiary">
                        {t('skills.modal.blank_name_hint')}
                      </span>
                    </label>

                    <label className="block">
                      <span className="block text-caption font-medium text-primary">
                        {t('skills.modal.blank_description')}
                      </span>
                      <input
                        type="text"
                        value={blankDescription}
                        disabled={creatingBlank}
                        placeholder={t('skills.modal.blank_description_placeholder')}
                        onChange={(event) => {
                          setBlankDescription(event.target.value)
                          if (actionError) setActionError(undefined)
                        }}
                        className="mt-1.5 h-9 w-full rounded-control border border-border-strong/80 bg-surface px-3 text-[13px] text-primary placeholder:text-tertiary/75 outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft"
                      />
                    </label>

                    <label className="block">
                      <span className="block text-caption font-medium text-primary">
                        {t('skills.modal.blank_body')}
                      </span>
                      <textarea
                        rows={7}
                        value={blankBody}
                        disabled={creatingBlank}
                        placeholder={t('skills.modal.blank_body_placeholder')}
                        onChange={(event) => {
                          setBlankBody(event.target.value)
                          if (actionError) setActionError(undefined)
                        }}
                        className="mt-1.5 min-h-[168px] w-full resize-y rounded-control border border-code-border bg-code-block-surface px-3.5 py-2.5 font-mono text-[12.5px] leading-[1.6] text-code-foreground placeholder:text-tertiary/75 outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft"
                      />
                    </label>
                  </form>
                ) : !importReview ? (
                  <form
                    className="flex flex-col gap-4 rounded-card border border-dashed border-border-strong bg-surface/65 p-5"
                    onSubmit={(event) => void handleInspectRemoteUrl(event)}
                  >
                    <div className="flex items-center gap-3">
                      <span className="grid size-9 shrink-0 place-items-center rounded-[10px] border border-border bg-surface-raised text-secondary shadow-xs">
                        <Globe aria-hidden="true" className="size-4" strokeWidth={1.75} />
                      </span>
                      <p className="text-[13px] leading-relaxed text-secondary">
                        {t('skills.modal.github_hint')}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="url"
                        value={githubUrl}
                        disabled={inspectingRemote}
                        placeholder={t('skills.modal.github_placeholder')}
                        onChange={(event) => {
                          setGithubUrl(event.target.value)
                          if (actionError) setActionError(undefined)
                        }}
                        className="h-9 min-w-0 flex-1 rounded-control border border-border-strong/80 bg-surface-raised px-3 font-mono text-[12.5px] text-primary placeholder:text-tertiary/75 outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft disabled:opacity-50"
                      />
                      <button
                        type="submit"
                        disabled={inspectingRemote || !githubUrl.trim()}
                        className="pact-pressable inline-flex h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-control border border-border-strong bg-surface-raised px-3.5 text-caption font-medium text-primary shadow-xs transition-colors hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {inspectingRemote ? (
                          <LoaderCircle aria-hidden="true" className="size-3.5 animate-spin" />
                        ) : null}
                        <span>
                          {inspectingRemote
                            ? t('skills.modal.github_fetching')
                            : t('skills.modal.github_fetch')}
                        </span>
                      </button>
                    </div>
                  </form>
                ) : (
                  <SkillImportReviewBody
                    review={importReview}
                    activeFile={importFileTab}
                    fileLoading={importFileLoading}
                    fileError={importFileError}
                    fileText={importFileText}
                    hasBlockingFindings={hasBlockingImportFindings}
                    reviewConfirmed={reviewConfirmed}
                    busy={inspectingRemote || installing}
                    onSelectFile={(filePath) => void selectImportFile(filePath)}
                    onReviewConfirmedChange={setReviewConfirmed}
                    secondaryActionLabel={t('skills.modal.github_change_url')}
                    onSecondaryAction={() => {
                      inspectSeqRef.current += 1
                      fileSeqRef.current += 1
                      void discardActiveReview()
                      setActionError(undefined)
                    }}
                  />
                )}

                {actionError ? (
                  <p
                    role="alert"
                    className="rounded-control border border-danger/30 bg-danger-muted/60 px-3.5 py-2.5 text-caption text-status-danger-foreground"
                  >
                    {actionError}
                  </p>
                ) : null}
              </div>
            )}
          </div>
        </ScrollArea>

        {/* Footer */}
        <footer className="flex items-center justify-between gap-2 border-t border-border bg-surface/60 px-6 py-3.5">
          {state.kind === 'preview' ? (
            <>
              <div>
                {!state.readOnly && !confirmDelete ? (
                  <button
                    type="button"
                    disabled={approving || deleting}
                    onClick={() => setConfirmDelete(true)}
                    className="pact-pressable inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control px-2.5 text-caption font-medium text-danger transition-colors hover:bg-danger-muted focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-50"
                  >
                    <Trash2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    <span>{t('skills.modal.delete_action')}</span>
                  </button>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={modalBusy}
                  onClick={handleClose}
                  className="pact-pressable h-8 cursor-pointer rounded-control border border-border bg-surface-raised px-3.5 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
                >
                  {t('common.close')}
                </button>
                {!state.readOnly && !state.skill.approved && previewDoc ? (
                  <button
                    type="button"
                    disabled={approving || deleting}
                    onClick={() => void handleApprove()}
                    className="pact-pressable inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-50"
                  >
                    <Check aria-hidden="true" className="size-3.5" strokeWidth={2} />
                    <span>
                      {approving ? t('skills.modal.approving') : t('skills.modal.approve_action')}
                    </span>
                  </button>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <div />
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={modalBusy}
                  onClick={handleClose}
                  className="pact-pressable h-8 cursor-pointer rounded-control border border-border bg-surface-raised px-3.5 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
                >
                  {t('common.cancel')}
                </button>
                {(addTab === 'local' || addTab === 'github') && importReview ? (
                  <button
                    type="button"
                    disabled={!canInstallReview}
                    onClick={() => void handleInstallReviewed()}
                    className="pact-pressable inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Plus aria-hidden="true" className="size-3.5" strokeWidth={2} />
                    <span>
                      {installing ? t('skills.modal.installing') : t('skills.modal.install_action')}
                    </span>
                  </button>
                ) : addTab === 'blank' ? (
                  <button
                    type="submit"
                    form="pact-blank-skill-form"
                    disabled={creatingBlank}
                    className="pact-pressable inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-50"
                  >
                    <Plus aria-hidden="true" className="size-3.5" strokeWidth={2} />
                    <span>
                      {creatingBlank ? t('skills.modal.creating') : t('skills.modal.create_action')}
                    </span>
                  </button>
                ) : null}
              </div>
            </>
          )}
        </footer>
      </dialog>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal
}
