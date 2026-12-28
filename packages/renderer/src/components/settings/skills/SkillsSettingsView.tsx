import { FolderOpen, Plus } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'

import type { UniversalSkill } from '@pact/contracts'

import { useI18n } from '../../../i18n/LocaleProvider'
import { ScrollArea } from '../../ui/ScrollArea'
import { loadPagedUniversalSkills } from './load-universal-skills'
import { SkillModal, type SkillModalState } from './SkillModal'

interface SkillsSettingsViewProps {
  isRemoteActive?: boolean | undefined
}

export function SkillsSettingsView({
  isRemoteActive = false,
}: SkillsSettingsViewProps): React.JSX.Element {
  const { t } = useI18n()
  const [skills, setSkills] = useState<UniversalSkill[]>([])
  const [loading, setLoading] = useState(!isRemoteActive)
  const [loadError, setLoadError] = useState<string | undefined>()
  const [actionError, setActionError] = useState<string | undefined>()
  const [togglingName, setTogglingName] = useState<string | undefined>()
  const [modalState, setModalState] = useState<SkillModalState | undefined>()

  const reloadSkills = useCallback(async () => {
    if (isRemoteActive) return
    setLoading(true)
    setLoadError(undefined)
    try {
      const result = await loadPagedUniversalSkills({ scope: 'global' }, t('skills.load_error'))
      if (!result.ok) {
        setLoadError(result.message)
      } else {
        setSkills(result.skills)
        setLoadError(undefined)
      }
    } catch (error) {
      setLoadError(error instanceof Error ? error.message : t('skills.load_error'))
    } finally {
      setLoading(false)
    }
  }, [isRemoteActive, t])

  useEffect(() => {
    if (isRemoteActive) return undefined
    let cancelled = false
    void (async () => {
      try {
        const result = await loadPagedUniversalSkills({ scope: 'global' }, t('skills.load_error'))
        if (cancelled) return
        if (!result.ok) {
          setLoadError(result.message)
        } else {
          setSkills(result.skills)
          setLoadError(undefined)
        }
      } catch (error) {
        if (!cancelled) {
          setLoadError(error instanceof Error ? error.message : t('skills.load_error'))
        }
      } finally {
        if (!cancelled) {
          setLoading(false)
        }
      }
    })()
    return () => {
      cancelled = true
    }
  }, [isRemoteActive, t])

  const handleToggle = async (skill: UniversalSkill): Promise<void> => {
    setTogglingName(skill.name)
    setActionError(undefined)
    try {
      const result = await window.pact?.setUniversalSkillEnabled({
        scope: 'global',
        name: skill.name,
        enabled: !skill.enabled,
      })
      if (!result) {
        setActionError(t('skills.load_error'))
      } else if (!result.ok) {
        setActionError(result.error.message)
      } else {
        setSkills((current) =>
          current.map((entry) => (entry.name === skill.name ? result.value : entry)),
        )
      }
    } catch (error) {
      setActionError(error instanceof Error ? error.message : t('skills.load_error'))
    } finally {
      setTogglingName(undefined)
    }
  }

  const handleOpenFolder = async (): Promise<void> => {
    setActionError(undefined)
    const result = await window.pact?.openGlobalSkillsFolder()
    if (result && !result.ok) {
      setActionError(result.error.message)
    }
  }

  return (
    <ScrollArea axis="y" className="h-full bg-surface" data-pact-skills-settings-view>
      <div className="mx-auto min-h-full w-full max-w-[48rem] px-section py-spacious sm:px-spacious">
        <header className="flex flex-wrap items-start justify-between gap-group border-b border-border pb-section">
          <div className="min-w-0 flex-1">
            <h1 className="text-title font-medium tracking-[-0.025em]">{t('skills.title')}</h1>
            <p className="mt-group max-w-[66ch] text-body leading-relaxed text-secondary">
              {t('skills.subtitle')}
            </p>
          </div>
          {!isRemoteActive ? (
            <button
              type="button"
              onClick={() => setModalState({ kind: 'add', targetScope: 'global' })}
              className="primary-action-button shrink-0"
            >
              <Plus aria-hidden="true" className="size-4" strokeWidth={2} />
              <span>{t('skills.add_skill')}</span>
            </button>
          ) : null}
        </header>

        {isRemoteActive ? (
          <div className="mt-section rounded-card border border-border bg-surface-raised p-5 text-body text-secondary">
            {t('skills.remote_local_only')}
          </div>
        ) : (
          <section
            aria-labelledby="global-skills-card-title"
            className="mt-section overflow-hidden rounded-card border border-border bg-surface-raised p-5"
          >
            <div className="flex flex-wrap items-start justify-between gap-3 border-b border-border pb-4">
              <div className="min-w-0 flex-1">
                <h2
                  id="global-skills-card-title"
                  className="text-body font-medium tracking-[-0.01em] text-primary"
                >
                  {t('skills.global_card_title')}
                </h2>
                <p className="mt-0.5 text-caption leading-relaxed text-secondary">
                  {t('skills.global_card_desc')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => void handleOpenFolder()}
                className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-control border border-border px-2.5 text-caption font-medium text-secondary transition-colors hover:bg-surface-muted hover:text-primary"
              >
                <FolderOpen aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
                <span>{t('skills.open_folder')}</span>
              </button>
            </div>

            {actionError ? (
              <p
                role="alert"
                className="mt-3 rounded-control bg-danger-muted px-3 py-2 text-caption text-danger"
              >
                {actionError}
              </p>
            ) : null}

            {loading ? (
              <div className="space-y-2.5 pt-4" aria-busy="true" aria-label={t('skills.loading')}>
                {[0, 1].map((item) => (
                  <div key={item} className="h-14 animate-pulse rounded-control bg-surface-muted" />
                ))}
              </div>
            ) : loadError ? (
              <div className="mt-4 rounded-control bg-danger-muted p-3.5 text-caption text-danger">
                <p>{loadError}</p>
                <button
                  type="button"
                  onClick={() => void reloadSkills()}
                  className="mt-2 h-7 rounded-control border border-current px-2.5 font-medium"
                >
                  {t('common.retry')}
                </button>
              </div>
            ) : skills.length === 0 ? (
              <p className="pt-5 text-caption leading-relaxed text-tertiary">
                {t('skills.empty_global')}
              </p>
            ) : (
              <ul className="divide-y divide-border pt-1">
                {skills.map((skill) => {
                  const busy = togglingName === skill.name
                  return (
                    <li
                      key={skill.name}
                      className="flex items-center justify-between gap-4 py-3 first:pt-2.5 last:pb-0.5"
                    >
                      <button
                        type="button"
                        onClick={() => setModalState({ kind: 'preview', skill })}
                        className="group min-w-0 flex-1 cursor-pointer text-left"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="truncate font-mono text-body font-medium text-primary group-hover:text-focus">
                            {skill.name}
                          </span>
                          {skill.hasScripts ? (
                            <span className="rounded-pill bg-surface-muted px-2 py-0.5 text-[11px] font-medium text-secondary">
                              {t('skills.has_scripts_badge')}
                            </span>
                          ) : null}
                          {!skill.approved ? (
                            <span className="rounded-pill bg-status-warning-muted px-2 py-0.5 text-[11px] font-medium text-status-warning-foreground">
                              {t('skills.review_needed')}
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 truncate text-caption text-secondary">
                          {skill.description}
                        </p>
                      </button>

                      <div className="flex shrink-0 items-center gap-2">
                        {!skill.approved ? (
                          <button
                            type="button"
                            onClick={() => setModalState({ kind: 'preview', skill })}
                            className="h-7 cursor-pointer rounded-control border border-border-strong bg-surface px-2.5 text-caption font-medium text-primary hover:bg-surface-muted"
                          >
                            {t('skills.review_action')}
                          </button>
                        ) : (
                          <button
                            type="button"
                            role="switch"
                            aria-checked={skill.enabled}
                            aria-label={t('skills.toggle_aria', { name: skill.name })}
                            disabled={busy}
                            onClick={() => void handleToggle(skill)}
                            className={`relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:opacity-50 ${
                              skill.enabled ? 'bg-focus' : 'bg-border-strong'
                            }`}
                          >
                            <span
                              aria-hidden="true"
                              className={`inline-block size-3.5 rounded-full bg-white shadow-xs transition-transform ${
                                skill.enabled ? 'translate-x-4' : 'translate-x-0.5'
                              }`}
                            />
                          </button>
                        )}
                      </div>
                    </li>
                  )
                })}
              </ul>
            )}
          </section>
        )}
      </div>

      {!isRemoteActive && modalState ? (
        <SkillModal
          state={modalState}
          onClose={() => setModalState(undefined)}
          onChanged={() => void reloadSkills()}
        />
      ) : null}
    </ScrollArea>
  )
}
