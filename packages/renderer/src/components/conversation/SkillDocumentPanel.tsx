import {
  AlertTriangle,
  BookOpen,
  ChevronLeft,
  FileText,
  Maximize2,
  Minimize2,
  RotateCcw,
  X,
} from 'lucide-react'
import { Component, lazy, Suspense, type ReactNode } from 'react'

import {
  agentDisplayName,
  type SkillDocument,
  type SkillSelection,
  type UniversalSkillDocument,
  type UniversalSkillSelection,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'

const CodeViewer = lazy(async () => {
  const module = await import('../project-file/ProjectCodeViewer')
  return { default: module.ProjectCodeViewer }
})

class SkillViewerBoundary extends Component<
  { children: ReactNode; content: string; fallbackMessage: string },
  { failed: boolean }
> {
  override state = { failed: false }
  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true }
  }
  override render(): ReactNode {
    return this.state.failed ? (
      <div className="flex h-full min-h-0 flex-col">
        <output className="shrink-0 border-b border-border p-group text-caption text-secondary">
          {this.props.fallbackMessage}
        </output>
        <ScrollArea
          as="pre"
          inset="sheet"
          className="min-h-0 flex-1 p-panel"
          viewportClassName="m-0 whitespace-pre-wrap break-words font-mono text-caption text-primary"
        >
          {this.props.content}
        </ScrollArea>
      </div>
    ) : (
      this.props.children
    )
  }
}

export type SkillDocumentTarget =
  | Pick<SkillSelection, 'id' | 'agentId' | 'name'>
  | (Pick<UniversalSkillSelection, 'origin' | 'id' | 'scope' | 'name'> & {
      expectedContentHash?: string | undefined
    })

export interface SkillDocumentPanelState {
  sessionId: string
  skill: SkillDocumentTarget
  activeFile?: string | undefined
  files?: string[] | undefined
  hasScripts?: boolean | undefined
  loading: boolean
  document?: SkillDocument | UniversalSkillDocument | undefined
  error?: string | undefined
}

function languageForSkillFile(path: string): string {
  const lower = path.toLowerCase()
  if (lower.endsWith('.md')) return 'markdown'
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return 'typescript'
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return 'javascript'
  if (lower.endsWith('.json')) return 'json'
  if (lower.endsWith('.sh') || lower.endsWith('.bash')) return 'shell'
  if (lower.endsWith('.py')) return 'python'
  return 'plaintext'
}

/** Read-only presentation in the existing Context Panel; App owns requests and replacement. */
export function SkillDocumentPanel({
  state,
  expanded,
  onExpandedChange,
  onClose,
  onBackToSideChat,
  onRetry,
  onSelectFile,
}: {
  state: SkillDocumentPanelState
  expanded: boolean
  onExpandedChange: (value: boolean) => void
  onClose: () => void
  onBackToSideChat?: (() => void) | undefined
  onRetry: () => void
  onSelectFile?: ((relativePath: string) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const label =
    'origin' in state.skill
      ? state.skill.scope === 'project'
        ? t('conversation.skill_panel.universal_project')
        : t('conversation.skill_panel.universal_global')
      : agentDisplayName(state.skill.agentId)
  const document = state.document
  const universalDoc = document && 'origin' in document ? document : undefined
  const activeFile = universalDoc?.activeFile ?? state.activeFile ?? 'SKILL.md'
  const showScriptsNotice = Boolean(universalDoc?.hasScripts ?? state.hasScripts)
  const rawFiles = universalDoc?.files ?? state.files ?? []
  const previewableFiles = rawFiles.filter(
    (filePath) =>
      filePath === 'SKILL.md' ||
      filePath.startsWith('references/') ||
      filePath.startsWith('scripts/'),
  )

  return (
    <section
      className="flex h-full min-h-0 flex-col"
      aria-label={t('conversation.skill_panel.aria')}
    >
      {onBackToSideChat ? (
        <div className="flex h-10 shrink-0 items-center border-b border-border px-3">
          <button
            type="button"
            className="inline-flex h-7 items-center gap-1 rounded-control px-2 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus"
            onClick={onBackToSideChat}
          >
            <ChevronLeft aria-hidden="true" className="size-4" strokeWidth={1.75} />
            {t('file.back_to_side_chat')}
          </button>
        </div>
      ) : null}
      <header className="flex shrink-0 items-start justify-between gap-group border-b border-border px-panel py-group">
        <div className="flex min-w-0 items-start gap-2.5">
          <BookOpen
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-secondary"
            strokeWidth={1.75}
          />
          <div className="min-w-0">
            <h2 className="break-all text-body font-medium text-primary">{state.skill.name}</h2>
            <p className="mt-0.5 text-caption text-tertiary">
              {label} · {document?.status === 'unavailable' ? 'Skill' : activeFile}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 gap-1">
          <button
            type="button"
            className="grid size-8 place-items-center rounded-control text-secondary hover:bg-surface-muted"
            aria-label={
              expanded
                ? t('conversation.skill_panel.restore_aria')
                : t('conversation.skill_panel.expand_aria')
            }
            onClick={() => onExpandedChange(!expanded)}
          >
            {expanded ? (
              <Minimize2 aria-hidden="true" className="size-4" />
            ) : (
              <Maximize2 aria-hidden="true" className="size-4" />
            )}
          </button>
          <button
            type="button"
            className="grid size-8 place-items-center rounded-control text-secondary hover:bg-surface-muted"
            aria-label={t('conversation.skill_panel.close_aria')}
            onClick={onClose}
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>
      </header>
      {showScriptsNotice ? (
        <div className="flex shrink-0 items-start gap-2 border-b border-border bg-status-warning-muted px-panel py-2 text-caption leading-snug text-status-warning-foreground">
          <AlertTriangle
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0"
            strokeWidth={1.85}
          />
          <span>{t('conversation.skill_panel.scripts_notice')}</span>
        </div>
      ) : null}
      {previewableFiles.length > 1 && onSelectFile ? (
        <div
          className="flex shrink-0 flex-wrap gap-1.5 border-b border-border px-panel py-2"
          role="tablist"
        >
          {previewableFiles.map((filePath) => {
            const selected = filePath === activeFile
            return (
              <button
                key={filePath}
                type="button"
                role="tab"
                aria-selected={selected}
                onClick={() => {
                  if (filePath !== activeFile) onSelectFile(filePath)
                }}
                className={`inline-flex cursor-pointer items-center gap-1 rounded-[7px] border px-2 py-0.5 font-mono text-[11.5px] transition-colors ${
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
      ) : null}
      {state.loading ? (
        <output className="p-panel text-caption text-secondary">
          {t('conversation.skill_panel.loading')}
        </output>
      ) : state.error ? (
        <div role="alert" className="p-panel text-caption text-secondary">
          <p>{state.error}</p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-group inline-flex min-h-8 items-center gap-2 rounded-control border border-border px-3 text-primary"
          >
            <RotateCcw aria-hidden="true" className="size-3.5" />
            {t('common.retry')}
          </button>
        </div>
      ) : document?.status === 'unavailable' ? (
        <div className="space-y-group p-panel text-caption leading-relaxed text-secondary">
          <p>{t('conversation.skill_panel.no_markdown')}</p>
          <p>{document.description}</p>
          {document.argumentHint ? (
            <p>{t('conversation.skill_panel.arguments', { hint: document.argumentHint })}</p>
          ) : null}
        </div>
      ) : document?.status === 'available' ? (
        <div className="min-h-0 flex-1">
          <SkillViewerBoundary
            key={`${document.skillId}:${document.contentHash}:${activeFile}`}
            content={document.content}
            fallbackMessage={t('conversation.skill_panel.viewer_unavailable')}
          >
            <Suspense
              fallback={
                <p className="p-panel text-caption text-secondary">
                  {t('conversation.skill_panel.opening')}
                </p>
              }
            >
              <CodeViewer
                path={`skill-${state.sessionId}-${'origin' in document ? document.scope : document.agentId}-${document.skillId}-${document.contentHash}/${activeFile}`}
                content={document.content}
                language={languageForSkillFile(activeFile)}
              />
            </Suspense>
          </SkillViewerBoundary>
        </div>
      ) : null}
    </section>
  )
}
