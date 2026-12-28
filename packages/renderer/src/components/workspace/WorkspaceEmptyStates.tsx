import { FolderPlus, MessageSquarePlus, Plus } from 'lucide-react'

import type { Project } from '@pact/contracts'

import type { SettingsPage } from './SettingsNavigation'

import { useI18n } from '../../i18n/LocaleProvider'

interface ProjectEmptyStateProps {
  adding: boolean
  error?: string | undefined
  updateAvailable?: boolean
  settingsButtonRef: React.RefObject<HTMLButtonElement | null>
  onAddProject: () => void
  onOpenSettings: (page: Exclude<SettingsPage, null>) => void
  onRetry: () => void
}

export function ProjectEmptyState({
  adding,
  error,
  onAddProject,
  onOpenSettings,
  onRetry,
  settingsButtonRef,
  updateAvailable,
}: ProjectEmptyStateProps): React.JSX.Element {
  const { t } = useI18n()
  return (
    <main className="flex min-h-full items-center justify-center px-section py-spacious max-[699px]:px-4 max-[699px]:py-6">
      <div className="w-full max-w-[32rem] text-center">
        <FolderPlus
          aria-hidden="true"
          className="mx-auto size-10 text-tertiary"
          strokeWidth={1.5}
        />
        <h2 className="mt-section text-title font-medium tracking-[-0.025em]">
          {t('workspace.empty.title')}
        </h2>
        <p className="mx-auto mt-group max-w-[54ch] text-body leading-relaxed text-secondary">
          {t('workspace.empty.subtitle')}
        </p>
        {error ? <ErrorNotice message={error} onRetry={onRetry} /> : null}
        <div className="mt-section flex flex-wrap items-center justify-center gap-group">
          <button
            className="primary-action-button"
            type="button"
            disabled={adding}
            data-busy={adding}
            aria-busy={adding}
            onClick={onAddProject}
          >
            {adding ? (
              <span className="primary-action-spinner" aria-hidden="true" />
            ) : (
              <FolderPlus aria-hidden="true" className="size-4" strokeWidth={1.75} />
            )}
            {adding ? t('workspace.empty.adding_project') : t('workspace.empty.add_project')}
          </button>
          <button
            ref={settingsButtonRef}
            className="h-9 rounded-control px-4 text-body font-medium text-secondary hover:bg-surface-muted hover:text-primary"
            type="button"
            onClick={() => onOpenSettings('session-defaults')}
          >
            {t('workspace.empty.open_settings')}
            {updateAvailable ? (
              <span className="ml-2 text-caption font-medium text-focus">
                {t('settings.nav.update_badge')}
              </span>
            ) : null}
          </button>
        </div>
      </div>
    </main>
  )
}

export function ProjectReadyState({
  project,
  creating = false,
  error,
  onCreate,
  onRetry,
}: {
  project: Project
  creating?: boolean | undefined
  error?: string | undefined
  onCreate: () => void
  onRetry: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  const [titlePrefix, titleSuffix = ''] = t('workspace.ready.title', {
    project: '\uE000',
  }).split('\uE000')
  return (
    <main className="flex min-h-full items-center justify-center px-section py-spacious max-[699px]:px-4 max-[699px]:py-6">
      <div className="w-full max-w-[30rem] text-center">
        <MessageSquarePlus
          aria-hidden="true"
          className="mx-auto size-9 text-tertiary"
          strokeWidth={1.5}
        />
        <h2 className="mt-section text-title font-medium tracking-[-0.025em]">
          {titlePrefix}
          <span className="inline-block rounded-control bg-surface-raised px-2.5 py-1 text-primary">
            {project.name}
          </span>
          {titleSuffix}
        </h2>
        <p className="mx-auto mt-group max-w-[48ch] text-body leading-relaxed text-secondary">
          {t('workspace.ready.subtitle')}
        </p>
        {error ? <ErrorNotice message={error} onRetry={onRetry} /> : null}
        <button
          className="primary-action-button mt-section"
          type="button"
          disabled={creating}
          data-busy={creating}
          aria-busy={creating}
          onClick={onCreate}
        >
          {creating ? (
            <span className="primary-action-spinner" aria-hidden="true" />
          ) : (
            <Plus aria-hidden="true" className="size-4" strokeWidth={1.8} />
          )}
          {creating ? t('workspace.ready.creating_session') : t('workspace.ready.new_session')}
        </button>
      </div>
    </main>
  )
}

function ErrorNotice({
  message,
  onRetry,
}: {
  message: string
  onRetry: () => void
}): React.JSX.Element {
  const { t } = useI18n()
  return (
    <div
      className="mt-section rounded-control bg-danger-muted px-group py-3 text-left text-caption text-danger"
      role="alert"
    >
      <p>{message}</p>
      <button
        className="mt-2 font-medium underline underline-offset-4"
        type="button"
        onClick={onRetry}
      >
        {t('common.retry')}
      </button>
    </div>
  )
}
