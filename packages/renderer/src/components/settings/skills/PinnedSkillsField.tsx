import { Plus, X } from 'lucide-react'
import { useState } from 'react'

import {
  MAX_PINNED_SKILLS_PER_ROLE,
  type UniversalSkill,
  type UniversalSkillRef,
} from '@pact/contracts'

import { useI18n } from '../../../i18n/LocaleProvider'

interface PinnedSkillsFieldProps {
  idPrefix: string
  pinnedSkills: readonly UniversalSkillRef[]
  availableSkills: readonly UniversalSkill[]
  hideMissingGlobal?: boolean | undefined
  disabled?: boolean | undefined
  readOnly?: boolean | undefined
  onChange: (next: UniversalSkillRef[]) => void
}

function refKey(ref: UniversalSkillRef): string {
  return `${ref.scope}:${ref.name}`
}

export function PinnedSkillsField({
  idPrefix,
  pinnedSkills,
  availableSkills,
  hideMissingGlobal = false,
  disabled = false,
  readOnly = false,
  onChange,
}: PinnedSkillsFieldProps): React.JSX.Element {
  const { t } = useI18n()
  const [pickerOpen, setPickerOpen] = useState(false)

  const availableByKey = new Map(availableSkills.map((skill) => [refKey(skill), skill]))
  const pinnedKeys = new Set(pinnedSkills.map(refKey))
  const candidates = availableSkills.filter(
    (skill) => skill.approved && skill.enabled && !pinnedKeys.has(refKey(skill)),
  )
  const atLimit = pinnedSkills.length >= MAX_PINNED_SKILLS_PER_ROLE

  const handleAdd = (skill: UniversalSkill): void => {
    if (atLimit || pinnedKeys.has(refKey(skill))) return
    onChange([...pinnedSkills, { scope: skill.scope, name: skill.name }])
    setPickerOpen(false)
  }

  const handleRemove = (target: UniversalSkillRef): void => {
    const key = refKey(target)
    onChange(pinnedSkills.filter((entry) => refKey(entry) !== key))
  }

  return (
    <div className="flex flex-col gap-1.5" data-pact-pinned-skills-field={idPrefix}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-caption font-medium text-secondary">{t('skills.pinned.label')}</span>
        <span className="font-mono text-[11px] text-tertiary tabular-nums">
          {pinnedSkills.length} / {MAX_PINNED_SKILLS_PER_ROLE}
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {pinnedSkills.map((ref) => {
          const key = refKey(ref)
          const resolved = availableByKey.get(key)
          const missing =
            availableSkills.length > 0 &&
            !resolved &&
            !(hideMissingGlobal && ref.scope === 'global')
          return (
            <span
              key={key}
              className={`inline-flex items-center gap-1.5 rounded-pill border px-2 py-0.5 text-[11.5px] ${
                missing
                  ? 'border-status-warning-foreground/35 bg-status-warning-muted text-status-warning-foreground'
                  : 'border-border bg-surface-raised text-primary'
              }`}
            >
              <span className="font-mono">{ref.name}</span>
              <span className="text-[10.5px] text-tertiary">
                {ref.scope === 'project'
                  ? t('skills.pinned.scope_project_short')
                  : t('skills.pinned.scope_global_short')}
              </span>
              {missing ? (
                <span className="text-[10.5px] font-medium">{t('skills.pinned.missing')}</span>
              ) : null}
              {!readOnly ? (
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={t('skills.pinned.remove_aria', { name: ref.name })}
                  onClick={() => handleRemove(ref)}
                  className="inline-flex size-3.5 cursor-pointer items-center justify-center rounded-full text-tertiary hover:bg-row-hover hover:text-primary disabled:opacity-40"
                >
                  <X aria-hidden="true" className="size-3" strokeWidth={2} />
                </button>
              ) : null}
            </span>
          )
        })}

        {!readOnly ? (
          <button
            type="button"
            disabled={disabled || atLimit}
            onClick={() => setPickerOpen((open) => !open)}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-pill border border-dashed border-border-strong px-2 text-[11.5px] font-medium text-secondary transition-colors hover:border-focus hover:text-primary disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Plus aria-hidden="true" className="size-3" strokeWidth={2} />
            <span>{t('skills.pinned.add_button')}</span>
          </button>
        ) : pinnedSkills.length === 0 ? (
          <span className="text-caption text-tertiary">{t('skills.pinned.empty')}</span>
        ) : null}
      </div>

      {pickerOpen && !readOnly && !disabled ? (
        <div className="rounded-control border border-border-strong bg-surface-raised p-1.5 shadow-sm">
          {candidates.length === 0 ? (
            <p className="px-2 py-1.5 text-caption text-tertiary">
              {t('skills.pinned.no_available')}
            </p>
          ) : (
            <ul className="max-h-40 space-y-0.5 overflow-auto">
              {candidates.map((skill) => (
                <li key={refKey(skill)}>
                  <button
                    type="button"
                    onClick={() => handleAdd(skill)}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-caption transition-colors hover:bg-row-hover"
                  >
                    <span className="min-w-0 truncate font-mono font-medium text-primary">
                      {skill.name}
                    </span>
                    <span className="shrink-0 text-[11px] text-tertiary">
                      {skill.scope === 'project'
                        ? t('skills.pinned.scope_project_short')
                        : t('skills.pinned.scope_global_short')}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      <p className="text-caption leading-snug text-tertiary">
        {t('skills.pinned.hint', { max: MAX_PINNED_SKILLS_PER_ROLE })}
      </p>
    </div>
  )
}
