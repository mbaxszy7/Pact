import { ArrowRight, Folder, GitBranch, GitCommitHorizontal, Info } from 'lucide-react'

import type { Project, ProjectWorktreeOverview, SessionCreateWorktreeInput } from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { SettingsSelect } from '../settings/session/SettingsSelect'

export interface SessionWorktreeDraft {
  mode: 'main' | 'worktree'
  subMode: 'new' | 'reuse'
  baseRef: string
  branchName: string
  reuseWorktreeId: string
}

export function resolveSessionCreateWorktreeInput(
  overview: ProjectWorktreeOverview | undefined,
  draft: SessionWorktreeDraft,
): SessionCreateWorktreeInput | undefined {
  if (!overview?.isGitRepo || draft.mode === 'main') return undefined
  if (draft.subMode === 'reuse') {
    return draft.reuseWorktreeId ? { mode: 'reuse', worktreeId: draft.reuseWorktreeId } : undefined
  }
  const trimmedBranch = draft.branchName.trim()
  const trimmedBase = draft.baseRef.trim()
  return {
    mode: 'new',
    ...(trimmedBase ? { baseRef: trimmedBase } : {}),
    ...(trimmedBranch ? { branchName: trimmedBranch } : {}),
  }
}

export function SessionWorktreeSection({
  project,
  overview,
  draft,
  disabled,
  onChange,
  onJumpToSession,
}: {
  project: Project
  overview: ProjectWorktreeOverview | undefined
  draft: SessionWorktreeDraft
  disabled: boolean
  onChange: (next: SessionWorktreeDraft) => void
  onJumpToSession?: ((sessionId: string) => void) | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()
  if (!overview?.isGitRepo) return null

  const preservedWorktrees = overview.worktrees.filter(
    (item) => item.status === 'preserved' && !item.activeSessionId,
  )
  const activeWorktrees = overview.worktrees.filter((item) => Boolean(item.activeSessionId))
  const existingCount = preservedWorktrees.length + activeWorktrees.length
  const effectiveBaseRef = draft.baseRef || overview.currentBranch || overview.branches[0] || ''
  const branchOptions = overview.branches.length
    ? overview.branches
    : overview.currentBranch
      ? [overview.currentBranch]
      : []

  return (
    <section
      className="border-b border-border py-section"
      aria-labelledby="session-workspace-title"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="session-workspace-title" className="text-subtitle font-medium tracking-[-0.015em]">
          {t('worktree_section.heading')}
        </h2>
        <span className="text-caption text-tertiary">{t('worktree_section.hint')}</span>
      </div>

      <div className="mt-group grid overflow-hidden rounded-card border border-border sm:grid-cols-2">
        <button
          type="button"
          disabled={disabled}
          data-selected={draft.mode === 'main'}
          aria-pressed={draft.mode === 'main'}
          onClick={() => onChange({ ...draft, mode: 'main' })}
          className="flex min-h-20 items-start gap-group bg-surface-raised px-panel py-group text-left transition-colors duration-150 hover:bg-surface-muted data-[selected=true]:bg-surface-muted disabled:opacity-55"
        >
          <span className="mt-0.5 text-tertiary">
            <Folder aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-2">
              <strong className="text-body font-medium text-primary">
                {t('worktree_section.main_title')}
              </strong>
              <span className="rounded-pill border border-border bg-surface-raised px-2 py-0.5 text-[11px] font-medium text-secondary">
                {t('common.default')}
              </span>
            </span>
            <span className="mt-1 flex flex-wrap items-center gap-1 text-caption text-secondary">
              <span>{t('worktree_section.main_work_in')}</span>
              <span className="font-mono text-primary">{project.name}</span>
              {overview.currentBranch ? (
                <>
                  <span>{t('worktree_section.main_on')}</span>
                  <span className="inline-flex items-center gap-1 font-mono text-primary">
                    <GitBranch
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-secondary"
                      strokeWidth={1.75}
                    />
                    <span>{overview.currentBranch}</span>
                  </span>
                </>
              ) : overview.detachedCommit ? (
                <>
                  <span>{t('worktree_section.main_at')}</span>
                  <span className="inline-flex items-center gap-1 font-mono text-primary">
                    <GitCommitHorizontal
                      aria-hidden="true"
                      className="size-3.5 shrink-0 text-secondary"
                      strokeWidth={1.75}
                    />
                    <span>{overview.detachedCommit}</span>
                  </span>
                </>
              ) : null}
            </span>
          </span>
        </button>

        <button
          type="button"
          disabled={disabled}
          data-selected={draft.mode === 'worktree'}
          aria-pressed={draft.mode === 'worktree'}
          onClick={() => {
            const firstPreserved = preservedWorktrees[0]?.id ?? ''
            onChange({
              ...draft,
              mode: 'worktree',
              baseRef: effectiveBaseRef,
              reuseWorktreeId: draft.reuseWorktreeId || firstPreserved,
            })
          }}
          className="flex min-h-20 items-start gap-group border-t border-border bg-surface-raised px-panel py-group text-left transition-colors duration-150 hover:bg-surface-muted data-[selected=true]:bg-surface-muted disabled:opacity-55 sm:border-l sm:border-t-0"
        >
          <span className="mt-0.5 text-focus">
            <GitBranch aria-hidden="true" className="size-4" strokeWidth={1.75} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="flex items-center justify-between gap-2">
              <strong className="text-body font-medium text-primary">
                {t('worktree_section.isolated_title')}
              </strong>
              {existingCount > 0 ? (
                <span className="text-[11px] text-tertiary">
                  {t('worktree_section.new_or_preserved')}
                </span>
              ) : null}
            </span>
            <span className="mt-1 block text-caption text-secondary">
              {t('worktree_section.isolated_desc')}
            </span>
          </span>
        </button>
      </div>

      {draft.mode === 'worktree' ? (
        <div className="mt-group space-y-group rounded-card border border-border bg-surface-muted p-panel">
          {existingCount > 0 ? (
            <div className="inline-flex rounded-control border border-border bg-surface-raised p-0.5 text-caption">
              <button
                type="button"
                disabled={disabled}
                onClick={() => onChange({ ...draft, subMode: 'new' })}
                className={`rounded-[6px] px-3 py-1 font-medium transition-colors ${
                  draft.subMode === 'new'
                    ? 'bg-navigation-selected text-primary'
                    : 'text-secondary hover:text-primary'
                }`}
              >
                {t('worktree_section.tab_new')}
              </button>
              <button
                type="button"
                disabled={disabled}
                onClick={() =>
                  onChange({
                    ...draft,
                    subMode: 'reuse',
                    reuseWorktreeId: draft.reuseWorktreeId || preservedWorktrees[0]?.id || '',
                  })
                }
                className={`rounded-[6px] px-3 py-1 font-medium transition-colors ${
                  draft.subMode === 'reuse'
                    ? 'bg-navigation-selected text-primary'
                    : 'text-secondary hover:text-primary'
                }`}
              >
                {t('worktree_section.tab_existing', { count: existingCount })}
              </button>
            </div>
          ) : null}

          {draft.subMode === 'new' || existingCount === 0 ? (
            <div className="space-y-group">
              <div className="grid gap-group sm:grid-cols-2">
                <div className="min-w-0">
                  <label
                    htmlFor="worktree-base-branch"
                    className="mb-1 block text-caption font-medium text-secondary"
                  >
                    {t('worktree_section.base_branch')}
                  </label>
                  <SettingsSelect
                    inline
                    id="worktree-base-branch"
                    disabled={disabled || branchOptions.length === 0}
                    value={effectiveBaseRef}
                    onChange={(event) => onChange({ ...draft, baseRef: event.target.value })}
                  >
                    {branchOptions.length === 0 ? (
                      <option value="">
                        {overview.detachedCommit ? `HEAD (${overview.detachedCommit})` : 'HEAD'}
                      </option>
                    ) : (
                      branchOptions.map((branch) => (
                        <option key={branch} value={branch}>
                          {branch === overview.currentBranch
                            ? t('worktree_section.branch_current_head', { branch })
                            : branch}
                        </option>
                      ))
                    )}
                  </SettingsSelect>
                </div>
                <div className="min-w-0">
                  <label
                    htmlFor="worktree-branch-name"
                    className="mb-1 block text-caption font-medium text-secondary"
                  >
                    {t('worktree_section.new_branch_name')}{' '}
                    <span className="font-normal text-tertiary">
                      {t('worktree_section.optional')}
                    </span>
                  </label>
                  <input
                    id="worktree-branch-name"
                    type="text"
                    disabled={disabled}
                    value={draft.branchName}
                    onChange={(event) => onChange({ ...draft, branchName: event.target.value })}
                    placeholder={t('worktree_section.branch_placeholder')}
                    className="h-7 w-full rounded-[7px] border border-border bg-surface-raised px-2 font-mono text-caption text-primary outline-none transition-colors hover:border-border-strong placeholder:text-tertiary focus:border-focus focus:ring-2 focus:ring-accent-soft focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-transparent disabled:cursor-not-allowed disabled:hover:border-border disabled:bg-surface-muted disabled:opacity-70"
                  />
                </div>
              </div>
              <p className="flex items-start gap-2 rounded-control border border-border bg-surface-raised px-3 py-2 text-caption text-secondary">
                <Info
                  aria-hidden="true"
                  className="mt-0.5 size-3.5 shrink-0 text-focus"
                  strokeWidth={1.75}
                />
                <span>
                  {t('worktree_section.env_copy_prefix')}
                  <span className="font-mono">.env</span>,{' '}
                  <span className="font-mono">.env.local</span>
                  {t('worktree_section.env_copy_and')}
                  <span className="font-mono">.env.*.local</span>
                  {t('worktree_section.env_copy_mid')}
                  <span className="font-mono">node_modules</span>
                  {t('worktree_section.env_copy_suffix')}
                </span>
              </p>
            </div>
          ) : (
            <div className="space-y-2">
              {preservedWorktrees.length > 0 ? (
                <>
                  <p className="text-[11px] font-medium uppercase tracking-wider text-tertiary">
                    {t('worktree_section.available_heading')}
                  </p>
                  <div className="space-y-1.5">
                    {preservedWorktrees.map((item) => {
                      const selected = draft.reuseWorktreeId === item.id
                      return (
                        <button
                          key={item.id}
                          type="button"
                          disabled={disabled}
                          onClick={() => onChange({ ...draft, reuseWorktreeId: item.id })}
                          data-selected={selected}
                          className="flex w-full items-center justify-between gap-3 rounded-control border border-border bg-surface-raised px-3 py-2 text-left transition-colors hover:bg-row-hover data-[selected=true]:border-focus data-[selected=true]:bg-navigation-selected"
                        >
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-2 text-caption font-medium text-primary">
                              <span className="font-mono">{item.branchName}</span>
                              {item.dirtyFileCount && item.dirtyFileCount > 0 ? (
                                <span className="rounded-pill bg-status-warning-muted px-2 py-0.5 text-[11px] font-normal text-status-warning-foreground">
                                  {t('worktree_section.uncommitted_files', {
                                    count: item.dirtyFileCount,
                                  })}
                                </span>
                              ) : null}
                            </span>
                            <span className="mt-0.5 block truncate font-mono text-[11px] text-tertiary">
                              {item.canonicalPath}
                            </span>
                          </span>
                          {selected ? (
                            <span className="shrink-0 text-caption font-medium text-focus">
                              {t('worktree_section.selected')}
                            </span>
                          ) : null}
                        </button>
                      )
                    })}
                  </div>
                </>
              ) : (
                <p className="rounded-control border border-border bg-surface-raised px-3 py-2 text-caption text-secondary">
                  {t('worktree_section.no_preserved')}
                </p>
              )}

              {activeWorktrees.length > 0 ? (
                <>
                  <p className="pt-1 text-[11px] font-medium uppercase tracking-wider text-tertiary">
                    {t('worktree_section.in_use_heading')}
                  </p>
                  <div className="space-y-1.5">
                    {activeWorktrees.map((item) => (
                      <div
                        key={item.id}
                        className="flex items-center justify-between gap-3 rounded-control border border-border bg-surface-raised px-3 py-2 opacity-85"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2 text-caption text-secondary">
                            <span className="font-mono font-medium">{item.branchName}</span>
                            <span className="text-[11px] text-tertiary">
                              {t('worktree_section.in_use_by', {
                                title:
                                  item.activeSessionTitle ??
                                  t('worktree_section.active_session_fallback'),
                              })}
                            </span>
                          </div>
                          <p className="mt-0.5 truncate font-mono text-[11px] text-tertiary">
                            {item.canonicalPath}
                          </p>
                        </div>
                        {item.activeSessionId && onJumpToSession ? (
                          <button
                            type="button"
                            onClick={() => onJumpToSession(item.activeSessionId!)}
                            className="inline-flex h-7 shrink-0 items-center gap-1 rounded-control border border-border px-2.5 text-caption font-medium text-primary hover:bg-surface-muted"
                          >
                            <span>{t('worktree_section.jump_to_session')}</span>
                            <ArrowRight aria-hidden="true" className="size-3" strokeWidth={1.75} />
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                </>
              ) : null}
            </div>
          )}
        </div>
      ) : null}
    </section>
  )
}
