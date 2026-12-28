import { AlertTriangle, Check, FileText, FolderOpen, Plus, Trash2, X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'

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

function FindingList({
  findings,
}: {
  findings: readonly UniversalSkillStaticFinding[]
}): React.JSX.Element | null {
  const { t } = useI18n()
  if (findings.length === 0) return null
  return (
    <div className="rounded-control border border-border bg-surface-muted p-3">
      <div className="text-caption font-medium text-primary">
        {t('skills.modal.findings_heading')}
      </div>
      <ul className="mt-1.5 space-y-1.5">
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

  const discardActiveReview = useCallback(async () => {
    fileSeqRef.current += 1
    setImportFileLoading(false)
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
    void discardActiveReview()
    onClose()
  }, [discardActiveReview, onClose])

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
    setActionError(undefined)
    try {
      const result = await window.pact?.readSkillImportReviewFile({
        reviewId: importReview.reviewId,
        relativePath,
      })
      if (!mountedRef.current || fileSeqRef.current !== seq) return
      if (!result) {
        setActionError(t('skills.load_error'))
      } else if (!result.ok) {
        setActionError(result.error.message)
      } else {
        setImportFileText({
          isText: result.value.isText,
          content: result.value.content,
          sizeBytes: result.value.sizeBytes,
        })
      }
    } catch (error) {
      if (mountedRef.current && fileSeqRef.current === seq) {
        setActionError(error instanceof Error ? error.message : t('skills.load_error'))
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

  return (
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
      className="fixed inset-0 z-50 m-0 flex size-full max-h-none max-w-none items-center justify-center border-0 bg-black/45 p-4 text-inherit backdrop-blur-[2px]"
    >
      <div className="flex max-h-[84vh] w-full max-w-[560px] flex-col overflow-hidden rounded-[14px] border border-border-strong bg-surface-raised shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-border px-5 py-3.5">
          <div className="min-w-0 flex-1">
            {state.kind === 'preview' ? (
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate font-mono text-body font-semibold text-primary">
                  {state.skill.name}
                </h2>
                <span className="rounded-pill bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-secondary">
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
              <h2 className="text-body font-semibold text-primary">
                {state.targetScope === 'project'
                  ? t('skills.modal.add_title_project')
                  : t('skills.modal.add_title_global')}
              </h2>
            )}
          </div>
          <button
            type="button"
            onClick={handleClose}
            aria-label={t('skills.modal.close_aria')}
            className="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-control text-secondary transition-colors hover:bg-row-hover hover:text-primary"
          >
            <X aria-hidden="true" className="size-4" strokeWidth={1.85} />
          </button>
        </div>

        {/* Body */}
        <ScrollArea axis="y" className="min-h-0 flex-1" viewportClassName="px-5 py-4">
          {state.kind === 'preview' ? (
            <div className="flex flex-col gap-3.5">
              {state.skill.description ? (
                <p className="text-caption leading-relaxed text-secondary">
                  {state.skill.description}
                </p>
              ) : null}

              {(previewDoc?.hasScripts ?? state.skill.hasScripts) ? (
                <div className="flex items-start gap-2 rounded-control bg-status-warning-muted px-3 py-2 text-caption leading-relaxed text-status-warning-foreground">
                  <AlertTriangle
                    aria-hidden="true"
                    className="mt-0.5 size-3.5 shrink-0"
                    strokeWidth={1.85}
                  />
                  <span>{t('skills.modal.scripts_notice')}</span>
                </div>
              ) : null}

              {previewDoc ? <FindingList findings={previewDoc.findings} /> : null}

              {/* File tabs */}
              <div className="flex flex-wrap gap-1.5" role="tablist">
                {(previewDoc?.files ?? state.skill.files)
                  .filter(
                    (filePath) =>
                      filePath === 'SKILL.md' ||
                      filePath.startsWith('references/') ||
                      filePath.startsWith('scripts/'),
                  )
                  .map((filePath) => {
                    const selected = filePath === activeFile
                    return (
                      <button
                        key={filePath}
                        type="button"
                        role="tab"
                        aria-selected={selected}
                        onClick={() => {
                          if (filePath !== activeFile) {
                            setPreviewLoading(true)
                            setPreviewError(undefined)
                            setActiveFile(filePath)
                          }
                        }}
                        className={`inline-flex items-center gap-1 rounded-[7px] border px-2.5 py-1 font-mono text-[11.5px] transition-colors ${
                          selected
                            ? 'border-focus bg-accent-soft text-focus'
                            : 'border-border bg-surface text-secondary hover:border-border-strong hover:text-primary'
                        }`}
                      >
                        <FileText aria-hidden="true" className="size-3" strokeWidth={1.75} />
                        <span>{filePath}</span>
                      </button>
                    )
                  })}
              </div>

              {previewLoading ? (
                <div className="rounded-control border border-border bg-code-surface px-3.5 py-6 text-center text-caption text-tertiary">
                  {t('skills.modal.loading_file')}
                </div>
              ) : previewError ? (
                <p
                  role="alert"
                  className="rounded-control bg-danger-muted px-3 py-2 text-caption text-danger"
                >
                  {previewError}
                </p>
              ) : previewDoc ? (
                <pre className="max-h-[300px] overflow-auto rounded-control border border-border bg-code-surface p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words text-primary">
                  {previewDoc.content}
                </pre>
              ) : null}

              {confirmDelete ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-control border border-danger/30 bg-danger-muted px-3 py-2.5 text-caption text-danger">
                  <span>{t('skills.modal.delete_confirm_prompt', { name: state.skill.name })}</span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={() => setConfirmDelete(false)}
                      className="h-7 rounded-control border border-border bg-surface-raised px-2.5 text-caption font-medium text-primary hover:bg-surface-muted"
                    >
                      {t('common.cancel')}
                    </button>
                    <button
                      type="button"
                      disabled={deleting}
                      onClick={() => void handleDelete()}
                      className="h-7 rounded-control bg-danger px-2.5 text-caption font-medium text-white hover:opacity-90 disabled:opacity-50"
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
                  className="rounded-control bg-danger-muted px-3 py-2 text-caption text-danger"
                >
                  {actionError}
                </p>
              ) : null}
            </div>
          ) : (
            <div className="flex flex-col gap-4">
              {/* Mode tabs */}
              <div
                className="inline-flex self-start rounded-control border border-border bg-surface-muted p-0.5"
                role="tablist"
              >
                {(
                  [
                    { id: 'local', label: t('skills.modal.tab_local') },
                    { id: 'blank', label: t('skills.modal.tab_blank') },
                    { id: 'github', label: t('skills.modal.tab_github') },
                  ] as const
                ).map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={addTab === tab.id}
                    onClick={() => {
                      if (tab.id !== addTab) {
                        addTabRef.current = tab.id
                        inspectSeqRef.current += 1
                        fileSeqRef.current += 1
                        setInspectingLocal(false)
                        setInspectingRemote(false)
                        setImportFileLoading(false)
                        void discardActiveReview()
                        setActionError(undefined)
                        setAddTab(tab.id)
                      }
                    }}
                    className={`cursor-pointer rounded-md px-3 py-1 text-caption font-medium transition-colors ${
                      addTab === tab.id
                        ? 'bg-surface-raised text-primary shadow-xs'
                        : 'text-secondary hover:text-primary'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {state.targetScope === 'project' ? (
                <p className="rounded-control bg-surface-muted px-3 py-2 text-caption leading-relaxed text-secondary">
                  {t('skills.modal.project_worktree_notice')}
                </p>
              ) : null}

              {addTab === 'local' ? (
                <div className="flex flex-col gap-3.5">
                  {!importReview ? (
                    <div className="flex flex-col items-start gap-3 rounded-card border border-dashed border-border-strong bg-surface p-4">
                      <p className="text-caption leading-relaxed text-secondary">
                        {t('skills.modal.local_hint')}
                      </p>
                      <button
                        type="button"
                        disabled={inspectingLocal}
                        onClick={() => void handlePickLocalFolder()}
                        className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control border border-border-strong bg-surface-raised px-3 text-caption font-medium text-primary transition-colors hover:bg-surface-muted disabled:opacity-50"
                      >
                        <FolderOpen aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                        <span>
                          {inspectingLocal
                            ? t('skills.modal.local_inspecting')
                            : t('skills.modal.local_choose_folder')}
                        </span>
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-mono text-body font-semibold text-primary">
                            {importReview.name}
                          </div>
                          <p className="mt-0.5 text-caption text-secondary">
                            {importReview.description}
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={inspectingLocal || installing}
                          onClick={() => void handlePickLocalFolder()}
                          className="h-7 shrink-0 rounded-control border border-border px-2.5 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary"
                        >
                          {t('skills.modal.local_choose_another')}
                        </button>
                      </div>

                      {importReview.conflictExists ? (
                        <p
                          role="alert"
                          className="rounded-control bg-danger-muted px-3 py-2 text-caption text-danger"
                        >
                          {t('skills.modal.conflict_notice', { name: importReview.name })}
                        </p>
                      ) : null}

                      {importReview.hasScripts ? (
                        <div className="flex items-start gap-2 rounded-control bg-status-warning-muted px-3 py-2 text-caption leading-relaxed text-status-warning-foreground">
                          <AlertTriangle
                            aria-hidden="true"
                            className="mt-0.5 size-3.5 shrink-0"
                            strokeWidth={1.85}
                          />
                          <span>{t('skills.modal.scripts_notice')}</span>
                        </div>
                      ) : null}

                      <FindingList findings={importReview.findings} />

                      <div className="flex flex-wrap gap-1.5" role="tablist">
                        {importReview.files.map((filePath) => {
                          const selected = filePath === importFileTab
                          return (
                            <button
                              key={filePath}
                              type="button"
                              role="tab"
                              aria-selected={selected}
                              onClick={() => void selectImportFile(filePath)}
                              className={`inline-flex items-center gap-1 rounded-[7px] border px-2.5 py-1 font-mono text-[11.5px] transition-colors ${
                                selected
                                  ? 'border-focus bg-accent-soft text-focus'
                                  : 'border-border bg-surface text-secondary hover:border-border-strong hover:text-primary'
                              }`}
                            >
                              <FileText aria-hidden="true" className="size-3" strokeWidth={1.75} />
                              <span>{filePath}</span>
                            </button>
                          )
                        })}
                      </div>

                      {importFileLoading ? (
                        <div className="rounded-control border border-border bg-code-surface px-3.5 py-5 text-center text-caption text-tertiary">
                          {t('skills.modal.loading_file')}
                        </div>
                      ) : importFileText && !importFileText.isText ? (
                        <div className="rounded-control border border-border bg-code-surface px-3.5 py-5 text-center text-caption text-tertiary">
                          {t('skills.modal.binary_file_preview', {
                            bytes: importFileText.sizeBytes,
                          })}
                        </div>
                      ) : (
                        <pre className="max-h-[220px] overflow-auto rounded-control border border-border bg-code-surface p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words text-primary">
                          {importFileText?.content ?? importReview.skillMarkdown}
                        </pre>
                      )}

                      {!importReview.conflictExists && !hasBlockingImportFindings ? (
                        <label className="flex cursor-pointer items-start gap-2 text-caption leading-snug text-primary">
                          <input
                            type="checkbox"
                            checked={reviewConfirmed}
                            disabled={installing}
                            onChange={(event) => setReviewConfirmed(event.target.checked)}
                            className="mt-0.5"
                          />
                          <span>{t('skills.modal.review_confirm_checkbox')}</span>
                        </label>
                      ) : null}
                    </>
                  )}
                </div>
              ) : addTab === 'blank' ? (
                <form
                  id="pact-blank-skill-form"
                  className="flex flex-col gap-3"
                  onSubmit={(event) => void handleCreateBlank(event)}
                >
                  <label className="block text-caption font-medium text-secondary">
                    {t('skills.modal.blank_name')}
                    <input
                      type="text"
                      value={blankName}
                      disabled={creatingBlank}
                      placeholder={t('skills.modal.blank_name_placeholder')}
                      onChange={(event) => {
                        setBlankName(event.target.value)
                        if (actionError) setActionError(undefined)
                      }}
                      className="mt-1 h-8 w-full rounded-[7px] border border-border bg-surface px-2.5 font-mono text-caption text-primary outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft"
                    />
                    <span className="mt-1 block font-normal text-tertiary">
                      {t('skills.modal.blank_name_hint')}
                    </span>
                  </label>

                  <label className="block text-caption font-medium text-secondary">
                    {t('skills.modal.blank_description')}
                    <input
                      type="text"
                      value={blankDescription}
                      disabled={creatingBlank}
                      placeholder={t('skills.modal.blank_description_placeholder')}
                      onChange={(event) => {
                        setBlankDescription(event.target.value)
                        if (actionError) setActionError(undefined)
                      }}
                      className="mt-1 h-8 w-full rounded-[7px] border border-border bg-surface px-2.5 text-caption text-primary outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft"
                    />
                  </label>

                  <label className="block text-caption font-medium text-secondary">
                    {t('skills.modal.blank_body')}
                    <textarea
                      rows={6}
                      value={blankBody}
                      disabled={creatingBlank}
                      placeholder={t('skills.modal.blank_body_placeholder')}
                      onChange={(event) => {
                        setBlankBody(event.target.value)
                        if (actionError) setActionError(undefined)
                      }}
                      className="mt-1 min-h-[120px] w-full resize-y rounded-[7px] border border-border bg-surface px-2.5 py-2 font-mono text-caption leading-relaxed text-primary outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft"
                    />
                  </label>
                </form>
              ) : (
                <div className="flex flex-col gap-3.5">
                  {!importReview ? (
                    <form
                      className="flex flex-col gap-3 rounded-card border border-dashed border-border-strong bg-surface p-4"
                      onSubmit={(event) => void handleInspectRemoteUrl(event)}
                    >
                      <p className="text-caption leading-relaxed text-secondary">
                        {t('skills.modal.github_hint')}
                      </p>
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
                          className="h-8 min-w-0 flex-1 rounded-[7px] border border-border bg-surface-raised px-2.5 font-mono text-caption text-primary outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft disabled:opacity-50"
                        />
                        <button
                          type="submit"
                          disabled={inspectingRemote || !githubUrl.trim()}
                          className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-control border border-border-strong bg-surface-raised px-3 text-caption font-medium text-primary transition-colors hover:bg-surface-muted disabled:cursor-not-allowed disabled:opacity-50"
                        >
                          <span>
                            {inspectingRemote
                              ? t('skills.modal.github_fetching')
                              : t('skills.modal.github_fetch')}
                          </span>
                        </button>
                      </div>
                    </form>
                  ) : (
                    <>
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="font-mono text-body font-semibold text-primary">
                            {importReview.name}
                          </div>
                          <p className="mt-0.5 text-caption text-secondary">
                            {importReview.description}
                          </p>
                          {importReview.sourceRepo && importReview.sourceCommit ? (
                            <p className="mt-1 font-mono text-[11px] text-tertiary">
                              {t('skills.modal.github_pinned_commit', {
                                repo: importReview.sourceRepo,
                                commit: importReview.sourceCommit.slice(0, 7),
                              })}
                            </p>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          disabled={inspectingRemote || installing}
                          onClick={() => {
                            inspectSeqRef.current += 1
                            fileSeqRef.current += 1
                            void discardActiveReview()
                            setActionError(undefined)
                          }}
                          className="h-7 shrink-0 cursor-pointer rounded-control border border-border px-2.5 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary"
                        >
                          {t('skills.modal.github_change_url')}
                        </button>
                      </div>

                      {importReview.conflictExists ? (
                        <p
                          role="alert"
                          className="rounded-control bg-danger-muted px-3 py-2 text-caption text-danger"
                        >
                          {t('skills.modal.conflict_notice', { name: importReview.name })}
                        </p>
                      ) : null}

                      {importReview.hasScripts ? (
                        <div className="flex items-start gap-2 rounded-control bg-status-warning-muted px-3 py-2 text-caption leading-relaxed text-status-warning-foreground">
                          <AlertTriangle
                            aria-hidden="true"
                            className="mt-0.5 size-3.5 shrink-0"
                            strokeWidth={1.85}
                          />
                          <span>{t('skills.modal.scripts_notice')}</span>
                        </div>
                      ) : null}

                      <FindingList findings={importReview.findings} />

                      <div className="flex flex-wrap gap-1.5" role="tablist">
                        {importReview.files.map((filePath) => {
                          const selected = filePath === importFileTab
                          return (
                            <button
                              key={filePath}
                              type="button"
                              role="tab"
                              aria-selected={selected}
                              onClick={() => void selectImportFile(filePath)}
                              className={`inline-flex items-center gap-1 rounded-[7px] border px-2.5 py-1 font-mono text-[11.5px] transition-colors ${
                                selected
                                  ? 'border-focus bg-accent-soft text-focus'
                                  : 'border-border bg-surface text-secondary hover:border-border-strong hover:text-primary'
                              }`}
                            >
                              <FileText aria-hidden="true" className="size-3" strokeWidth={1.75} />
                              <span>{filePath}</span>
                            </button>
                          )
                        })}
                      </div>

                      {importFileLoading ? (
                        <div className="rounded-control border border-border bg-code-surface px-3.5 py-5 text-center text-caption text-tertiary">
                          {t('skills.modal.loading_file')}
                        </div>
                      ) : importFileText && !importFileText.isText ? (
                        <div className="rounded-control border border-border bg-code-surface px-3.5 py-5 text-center text-caption text-tertiary">
                          {t('skills.modal.binary_file_preview', {
                            bytes: importFileText.sizeBytes,
                          })}
                        </div>
                      ) : (
                        <pre className="max-h-[220px] overflow-auto rounded-control border border-border bg-code-surface p-3 font-mono text-[12px] leading-relaxed whitespace-pre-wrap break-words text-primary">
                          {importFileText?.content ?? importReview.skillMarkdown}
                        </pre>
                      )}

                      {!importReview.conflictExists && !hasBlockingImportFindings ? (
                        <label className="flex cursor-pointer items-start gap-2 text-caption leading-snug text-primary">
                          <input
                            type="checkbox"
                            checked={reviewConfirmed}
                            disabled={installing}
                            onChange={(event) => setReviewConfirmed(event.target.checked)}
                            className="mt-0.5"
                          />
                          <span>{t('skills.modal.review_confirm_checkbox')}</span>
                        </label>
                      ) : null}
                    </>
                  )}
                </div>
              )}

              {actionError ? (
                <p
                  role="alert"
                  className="rounded-control bg-danger-muted px-3 py-2 text-caption text-danger"
                >
                  {actionError}
                </p>
              ) : null}
            </div>
          )}
        </ScrollArea>

        {/* Footer */}
        <div className="flex items-center justify-between gap-2 border-t border-border px-5 py-3">
          {state.kind === 'preview' ? (
            <>
              <div>
                {!state.readOnly && !confirmDelete ? (
                  <button
                    type="button"
                    disabled={approving || deleting}
                    onClick={() => setConfirmDelete(true)}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control px-2.5 text-caption font-medium text-danger transition-colors hover:bg-danger-muted disabled:opacity-50"
                  >
                    <Trash2 aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                    <span>{t('skills.modal.delete_action')}</span>
                  </button>
                ) : null}
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleClose}
                  className="h-8 cursor-pointer rounded-control border border-border px-3 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary"
                >
                  {t('common.close')}
                </button>
                {!state.readOnly && !state.skill.approved && previewDoc ? (
                  <button
                    type="button"
                    disabled={approving || deleting}
                    onClick={() => void handleApprove()}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse hover:opacity-90 disabled:opacity-50"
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
                  onClick={handleClose}
                  className="h-8 cursor-pointer rounded-control border border-border px-3 text-caption font-medium text-secondary hover:bg-surface-muted hover:text-primary"
                >
                  {t('common.cancel')}
                </button>
                {(addTab === 'local' || addTab === 'github') && importReview ? (
                  <button
                    type="button"
                    disabled={!canInstallReview}
                    onClick={() => void handleInstallReviewed()}
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-45"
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
                    className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-control bg-surface-inverse px-3.5 text-caption font-medium text-inverse hover:opacity-90 disabled:opacity-50"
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
        </div>
      </div>
    </dialog>
  )
}
