import { Info, Lock, TriangleAlert } from 'lucide-react'
import { useEffect, useState } from 'react'

import {
  AGENTS,
  agentDisplayName,
  BUILTIN_ADVISOR_ROLE_ID,
  BUILTIN_ADVISOR_SLUG,
  defaultRoleSchema,
  fitsLeadCompactRosterBudget,
  isReservedRoleSlug,
  MAX_ROLE_DISPLAY_NAME_CHARS,
  MAX_ROLE_INSTRUCTIONS_BYTES,
  MAX_ROLE_SPECIALTY_CHARS,
  MAX_WRITE_SCOPE_CHARS,
  MAX_WRITE_SCOPE_GLOBS,
  ROLE_SLUG_PATTERN,
  type AgentModelCatalog,
  type DefaultRole,
  type RoleCapability,
  type RuntimeAgentId,
  type SessionPermissionMode,
  type SessionSettingsEditorState,
  type UniversalSkill,
  type UniversalSkillRef,
} from '@pact/contracts'

import type { AgentPairAvailability } from './SessionSettingsFields'

import { useI18n } from '../../../i18n/LocaleProvider'
import { PinnedSkillsField } from '../skills/PinnedSkillsField'
import { SettingsSelect, visibleModelOptions } from './SettingsSelect'

const utf8Encoder = new TextEncoder()
const EMPTY_SKILLS: readonly UniversalSkill[] = []

export interface RoleEditorFormProps {
  idPrefix: string
  scope: 'app' | 'session'
  formId?: string | undefined
  role: DefaultRole | null
  allActiveRoles: readonly DefaultRole[]
  defaultAgentId: RuntimeAgentId
  permissionMode?: SessionPermissionMode | undefined
  modelCatalogs: SessionSettingsEditorState['modelCatalogs']
  agentAvailability?: AgentPairAvailability | undefined
  availableSkills?: readonly UniversalSkill[] | undefined
  disabled: boolean
  refreshing?: boolean | undefined
  renderFooter?: boolean | undefined
  onActiveAgentChange?: (agentId: RuntimeAgentId) => void
  onCancel: () => void
  onSave: (role: DefaultRole) => void
}

const unavailableCatalog = (agentId: RuntimeAgentId): AgentModelCatalog => ({
  agentId,
  status: 'unavailable',
  models: [],
  checkedAt: new Date(0).toISOString(),
})

function sanitizeSlugDraft(raw: string): string {
  return raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9-]/gu, '')
    .slice(0, 32)
}

function stripControlChars(raw: string): string {
  return raw.replaceAll(/\p{Cc}+/gu, ' ')
}

function parseWriteScopeInput(
  raw: string,
  t: ReturnType<typeof useI18n>['t'],
): {
  readonly globs: string[] | null
  readonly error?: string
} {
  const parts = raw
    .split(',')
    .map((item) => stripControlChars(item).trim())
    .filter((item) => item.length > 0)
  if (parts.length === 0) return { globs: null }
  if (parts.length > MAX_WRITE_SCOPE_GLOBS) {
    return {
      globs: null,
      error: t('role_editor.err.scope_max_globs', { max: MAX_WRITE_SCOPE_GLOBS }),
    }
  }
  for (const part of parts) {
    if (part.length > 120) {
      return { globs: null, error: t('role_editor.err.scope_pattern_long') }
    }
  }
  if (parts.join(', ').length > MAX_WRITE_SCOPE_CHARS) {
    return {
      globs: null,
      error: t('role_editor.err.scope_too_long', { max: MAX_WRITE_SCOPE_CHARS }),
    }
  }
  return { globs: parts }
}

export function RoleEditorForm({
  idPrefix,
  scope,
  formId,
  role,
  allActiveRoles,
  defaultAgentId,
  permissionMode,
  modelCatalogs,
  agentAvailability,
  availableSkills = EMPTY_SKILLS,
  disabled,
  refreshing = false,
  renderFooter = true,
  onActiveAgentChange,
  onCancel,
  onSave,
}: RoleEditorFormProps): React.JSX.Element {
  const { t, tKey } = useI18n()
  const isEdit = role !== null
  const isBuiltin = Boolean(role?.isBuiltin)

  const [displayName, setDisplayName] = useState(role?.displayName ?? '')
  const [slug, setSlug] = useState(role?.slug ?? '')
  const [specialty, setSpecialty] = useState(role?.specialty ?? '')
  const [capability, setCapability] = useState<RoleCapability>(
    isBuiltin ? 'read_only' : (role?.capability ?? 'read_only'),
  )
  const [writeScopeText, setWriteScopeText] = useState(role?.writeScope?.join(', ') ?? '')
  const [agentId, setAgentId] = useState<RuntimeAgentId>(() => {
    if (role?.agentId) return role.agentId
    if (!agentAvailability?.[defaultAgentId]?.disabled) return defaultAgentId
    return (
      AGENTS.find((id) => agentAvailability?.[id]?.available) ??
      AGENTS.find((id) => !agentAvailability?.[id]?.disabled) ??
      defaultAgentId
    )
  })
  const [model, setModel] = useState<string | null>(role?.model ?? null)
  const [effort, setEffort] = useState<string | null>(role?.effort ?? null)
  const [instructions, setInstructions] = useState(role?.instructions ?? '')
  const [pinnedSkills, setPinnedSkills] = useState<UniversalSkillRef[]>(role?.pinnedSkills ?? [])
  const [validationError, setValidationError] = useState<string | undefined>()

  useEffect(() => {
    onActiveAgentChange?.(agentId)
  }, [agentId, onActiveAgentChange])

  const catalog = modelCatalogs[agentId] ?? unavailableCatalog(agentId)
  const selectedModel = catalog.models.find((item) => item.id === model)
  const modelUnavailable = !refreshing && model !== null && !selectedModel
  const efforts = selectedModel?.supportedEfforts ?? []
  const effortUnavailable = !refreshing && effort !== null && !efforts.includes(effort)
  const effortFixed =
    !refreshing && model !== null && !modelUnavailable && efforts.length === 0 && !effortUnavailable
  const visibleModels = visibleModelOptions(catalog.models, model)

  const duplicateDisplayNames = new Map<string, number>()
  for (const option of visibleModels) {
    duplicateDisplayNames.set(
      option.displayName,
      (duplicateDisplayNames.get(option.displayName) ?? 0) + 1,
    )
  }

  const existingSlugs = new Set(
    allActiveRoles.filter((entry) => entry.id !== role?.id).map((entry) => entry.slug),
  )

  const handleSubmit = (event: React.FormEvent): void => {
    event.preventDefault()
    event.stopPropagation()

    const trimmedName = stripControlChars(displayName).trim()
    const normalizedSlug = isEdit ? role.slug : sanitizeSlugDraft(slug.trim())
    const trimmedSpecialty = stripControlChars(specialty).trim()

    if (!trimmedName) {
      setValidationError(t('role_editor.err.name_required'))
      return
    }
    if (trimmedName.length > MAX_ROLE_DISPLAY_NAME_CHARS) {
      setValidationError(t('role_editor.err.name_too_long', { max: MAX_ROLE_DISPLAY_NAME_CHARS }))
      return
    }
    if (!isEdit) {
      if (!normalizedSlug || !ROLE_SLUG_PATTERN.test(normalizedSlug)) {
        setValidationError(t('role_editor.err.slug_invalid'))
        return
      }
      if (normalizedSlug === BUILTIN_ADVISOR_SLUG || isReservedRoleSlug(normalizedSlug)) {
        setValidationError(t('role_editor.err.slug_reserved', { slug: normalizedSlug }))
        return
      }
      if (existingSlugs.has(normalizedSlug)) {
        setValidationError(t('role_editor.err.slug_duplicate', { slug: normalizedSlug }))
        return
      }
    }
    if (!trimmedSpecialty) {
      setValidationError(t('role_editor.err.specialty_required'))
      return
    }
    if (agentAvailability?.[agentId]?.disabled && agentId !== role?.agentId) {
      setValidationError(
        t('runtime.cli.error.agent_disabled', { agent: agentDisplayName(agentId) }),
      )
      return
    }
    if (trimmedSpecialty.length > MAX_ROLE_SPECIALTY_CHARS) {
      setValidationError(t('role_editor.err.specialty_too_long', { max: MAX_ROLE_SPECIALTY_CHARS }))
      return
    }

    const effectiveCapability: RoleCapability = isBuiltin ? 'read_only' : capability
    let parsedScope: string[] | null = null
    if (effectiveCapability === 'write') {
      const scopeResult = parseWriteScopeInput(writeScopeText, t)
      if (scopeResult.error) {
        setValidationError(scopeResult.error)
        return
      }
      parsedScope = scopeResult.globs
    }

    if (utf8Encoder.encode(instructions).byteLength > MAX_ROLE_INSTRUCTIONS_BYTES) {
      setValidationError(t('role_editor.err.instructions_too_long'))
      return
    }

    const nextRole: DefaultRole = {
      id: isBuiltin ? BUILTIN_ADVISOR_ROLE_ID : (role?.id ?? crypto.randomUUID()),
      slug: isBuiltin ? BUILTIN_ADVISOR_SLUG : normalizedSlug,
      isBuiltin,
      displayName: trimmedName,
      specialty: trimmedSpecialty,
      capability: effectiveCapability,
      writeScope: effectiveCapability === 'write' ? parsedScope : null,
      agentId,
      model,
      effort: model === null ? null : effort,
      speed: isEdit && agentId === role.agentId ? (role.speed ?? 'native') : 'native',
      instructions: instructions.trim(),
      pinnedSkills,
      position: role?.position ?? allActiveRoles.length,
    }
    const parsedRole = defaultRoleSchema.safeParse(nextRole)
    if (!parsedRole.success) {
      setValidationError(parsedRole.error.issues[0]?.message ?? t('role_editor.err.invalid'))
      return
    }
    const mergedRoster = isEdit
      ? allActiveRoles.map((entry) => (entry.id === parsedRole.data.id ? parsedRole.data : entry))
      : [...allActiveRoles, parsedRole.data]
    if (!fitsLeadCompactRosterBudget(mergedRoster)) {
      setValidationError(t('role_editor.err.roster_budget'))
      return
    }

    setValidationError(undefined)
    onSave(parsedRole.data)
  }

  const isCompact = scope === 'session'

  return (
    <form id={formId} className="flex flex-col gap-3 pt-1" onSubmit={handleSubmit}>
      {isBuiltin ? (
        <div className="flex items-start gap-2 rounded-control bg-surface-muted px-3 py-2 text-caption leading-relaxed text-secondary">
          <Lock aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
          <span>{t('role_editor.builtin_notice')}</span>
        </div>
      ) : null}

      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
        <label className="block min-w-0 text-caption font-medium text-secondary">
          {t('role_editor.display_name')}
          <input
            id={`${idPrefix}-role-name`}
            type="text"
            className="mt-1 h-7 w-full rounded-[7px] border border-border bg-surface-raised px-2 text-caption text-primary outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-transparent disabled:cursor-not-allowed disabled:hover:border-border disabled:bg-surface-muted disabled:opacity-65"
            value={displayName}
            maxLength={MAX_ROLE_DISPLAY_NAME_CHARS}
            placeholder={t('role_editor.display_name_placeholder')}
            disabled={disabled}
            onChange={(event) => {
              setDisplayName(stripControlChars(event.target.value))
              if (validationError) setValidationError(undefined)
            }}
          />
        </label>

        <label className="block min-w-0 text-caption font-medium text-secondary">
          {t('role_editor.slug')}
          <input
            id={`${idPrefix}-role-slug`}
            type="text"
            className="mt-1 h-7 w-full rounded-[7px] border border-border bg-surface-raised px-2 font-mono text-caption text-primary outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-transparent disabled:cursor-not-allowed disabled:hover:border-border disabled:bg-surface-muted disabled:opacity-65"
            value={slug}
            maxLength={32}
            placeholder={t('role_editor.slug_placeholder')}
            disabled={disabled || isEdit}
            onChange={(event) => {
              setSlug(sanitizeSlugDraft(event.target.value))
              if (validationError) setValidationError(undefined)
            }}
          />
        </label>
      </div>

      <div className="min-w-0">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={`${idPrefix}-role-specialty`}
            className="text-caption font-medium text-secondary"
          >
            {t('role_editor.specialty')}
          </label>
          <span className="font-mono text-caption font-normal text-tertiary tabular-nums">
            {specialty.length} / {MAX_ROLE_SPECIALTY_CHARS}
          </span>
        </div>
        <input
          id={`${idPrefix}-role-specialty`}
          type="text"
          className="mt-1 h-7 w-full rounded-[7px] border border-border bg-surface-raised px-2 text-caption text-primary outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-transparent disabled:cursor-not-allowed disabled:hover:border-border disabled:bg-surface-muted disabled:opacity-65"
          value={specialty}
          maxLength={MAX_ROLE_SPECIALTY_CHARS}
          placeholder={t('role_editor.specialty_placeholder')}
          disabled={disabled}
          onChange={(event) => {
            setSpecialty(stripControlChars(event.target.value))
            if (validationError) setValidationError(undefined)
          }}
        />
      </div>

      <fieldset className="flex flex-col gap-1.5 border-0 p-0">
        <legend className="text-caption font-medium text-secondary">
          {t('session_settings.access_level')}
        </legend>
        <div className="inline-flex self-start rounded-control border border-border bg-surface-muted p-0.5">
          <button
            type="button"
            className={`rounded-md px-3 py-1 text-caption font-medium transition-colors ${
              capability === 'read_only'
                ? 'bg-surface-raised text-primary shadow-xs'
                : 'text-secondary hover:text-primary'
            } disabled:cursor-not-allowed disabled:opacity-50`}
            aria-pressed={capability === 'read_only'}
            disabled={disabled}
            onClick={() => setCapability('read_only')}
          >
            {t('session_settings.read_only')}
          </button>
          <button
            type="button"
            className={`rounded-md px-3 py-1 text-caption font-medium transition-colors ${
              capability === 'write'
                ? 'bg-surface-raised text-primary shadow-xs'
                : 'text-secondary hover:text-primary'
            } disabled:cursor-not-allowed disabled:opacity-50`}
            aria-pressed={capability === 'write'}
            disabled={disabled || isBuiltin}
            onClick={() => {
              if (!isBuiltin) setCapability('write')
            }}
          >
            {t('session_settings.can_edit_files')}
          </button>
        </div>
        <p className="text-caption text-tertiary">
          {capability === 'write'
            ? t('session_settings.can_edit_hint')
            : t('session_settings.read_only_hint')}
        </p>
      </fieldset>

      {capability === 'write' && !isBuiltin ? (
        <label className="block min-w-0 text-caption font-medium text-secondary">
          {t('role_editor.write_scope')}
          <input
            id={`${idPrefix}-role-scope`}
            type="text"
            className="mt-1 h-7 w-full rounded-[7px] border border-border bg-surface-raised px-2 font-mono text-caption text-primary outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-transparent disabled:cursor-not-allowed disabled:hover:border-border disabled:bg-surface-muted disabled:opacity-65"
            value={writeScopeText}
            maxLength={MAX_WRITE_SCOPE_CHARS}
            placeholder="apps/desktop/src/renderer/**"
            disabled={disabled}
            onChange={(event) => {
              setWriteScopeText(event.target.value)
              if (validationError) setValidationError(undefined)
            }}
          />
        </label>
      ) : null}

      <div className={isCompact ? 'flex flex-col gap-2' : 'grid gap-2.5 sm:grid-cols-3'}>
        <label className="block min-w-0 text-caption font-medium text-secondary">
          {t('session_settings.agent_cli')}
          <SettingsSelect
            id={`${idPrefix}-role-cli`}
            aria-label={t('role_editor.role_cli_aria')}
            value={agentId}
            disabled={disabled}
            onChange={(event) => {
              const nextCli = AGENTS.find((id) => id === event.target.value)
              if (nextCli) {
                setAgentId(nextCli)
                if (nextCli !== agentId) {
                  setModel(null)
                  setEffort(null)
                }
              }
            }}
          >
            {AGENTS.filter(
              (id) => !agentAvailability?.[id]?.disabled || id === role?.agentId || id === agentId,
            ).map((id) => {
              const availability = agentAvailability?.[id]
              const isDisabledNewChoice = Boolean(availability?.disabled && id !== role?.agentId)
              const unavailable = availability ? !availability.available : false
              const suffix = unavailable
                ? ` — ${availability?.reason ?? t('session_settings.not_ready')}`
                : ''
              return (
                <option key={id} value={id} disabled={isDisabledNewChoice}>
                  {agentDisplayName(id)}
                  {suffix}
                </option>
              )
            })}
          </SettingsSelect>
        </label>

        <div
          className={
            isCompact ? 'grid grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)] gap-2' : 'contents'
          }
        >
          <label className="block min-w-0 text-caption font-medium text-secondary">
            {t('session_settings.model')}
            <SettingsSelect
              id={`${idPrefix}-role-model`}
              aria-label={t('role_editor.role_model_aria')}
              value={model ?? ''}
              disabled={disabled || refreshing}
              onChange={(event) => {
                setModel(event.target.value || null)
                setEffort(null)
              }}
            >
              <option value="">{t('session_settings.use_cli_default')}</option>
              {modelUnavailable && model ? (
                <option value={model}>
                  {t('session_settings.unavailable_suffix', { value: model })}
                </option>
              ) : null}
              {visibleModels.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.displayName}
                  {(duplicateDisplayNames.get(option.displayName) ?? 0) > 1 &&
                  option.id !== option.displayName
                    ? ` (${option.id})`
                    : ''}
                </option>
              ))}
            </SettingsSelect>
          </label>

          <label
            className="block min-w-0 text-caption font-medium text-secondary"
            title={
              model === null && !modelUnavailable
                ? t('session_settings.effort_title_select_model')
                : effortFixed
                  ? t('session_settings.effort_title_fixed')
                  : undefined
            }
          >
            {t('session_settings.effort')}
            <SettingsSelect
              id={`${idPrefix}-role-effort`}
              aria-label={t('role_editor.role_effort_aria')}
              value={effort ?? ''}
              disabled={disabled || refreshing || model === null || modelUnavailable || effortFixed}
              onChange={(event) => setEffort(event.target.value || null)}
            >
              <option value="">
                {model === null
                  ? t('session_settings.select_model_first')
                  : effortFixed
                    ? t('session_settings.fixed_by_model')
                    : t('session_settings.use_model_default')}
              </option>
              {effortUnavailable && effort ? (
                <option value={effort}>
                  {t('session_settings.unavailable_suffix', { value: effort })}
                </option>
              ) : null}
              {efforts.map((value) => (
                <option key={value} value={value}>
                  {value === selectedModel?.defaultEffort
                    ? t('session_settings.recommended_suffix', { value })
                    : value}
                </option>
              ))}
            </SettingsSelect>
          </label>
        </div>
      </div>

      {!refreshing && catalog.status === 'unavailable' && (catalog.detailCode || catalog.detail) ? (
        <p className="text-caption leading-relaxed text-status-warning-foreground">
          {(catalog.detailCode ? tKey(catalog.detailCode, catalog.detailParams) : undefined) ??
            catalog.detail}
        </p>
      ) : null}

      {permissionMode === 'auto' &&
      agentId === 'agy' &&
      (isBuiltin || capability === 'read_only') ? (
        <div
          data-pact-agy-readonly-auto-editor-notice
          className="flex items-start gap-2 rounded-control border border-status-warning/25 bg-status-warning-muted px-2.5 py-2 text-caption leading-relaxed text-status-warning-foreground"
        >
          <TriangleAlert
            aria-hidden="true"
            className="mt-0.5 size-3.5 shrink-0"
            strokeWidth={1.75}
          />
          <span>{t('session_settings.agy_readonly_auto_detail_notice')}</span>
        </div>
      ) : null}

      <label className="block min-w-0 text-caption font-medium text-secondary">
        {t('role_editor.instructions')}
        <textarea
          id={`${idPrefix}-role-instructions`}
          rows={4}
          className="mt-1 min-h-[84px] w-full resize-y rounded-[7px] border border-border bg-surface-raised px-2.5 py-2 font-mono text-caption leading-relaxed text-primary outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-transparent disabled:cursor-not-allowed disabled:hover:border-border disabled:bg-surface-muted disabled:opacity-65"
          value={instructions}
          placeholder={t('role_editor.instructions_placeholder')}
          disabled={disabled}
          onChange={(event) => {
            setInstructions(event.target.value)
            if (validationError) setValidationError(undefined)
          }}
        />
      </label>

      <PinnedSkillsField
        idPrefix={`${idPrefix}-role`}
        pinnedSkills={pinnedSkills}
        availableSkills={availableSkills}
        disabled={disabled}
        onChange={setPinnedSkills}
      />

      {scope === 'session' &&
      isEdit &&
      !isBuiltin &&
      (capability === 'write' || role?.capability === 'write') ? (
        <div className="flex items-start gap-2 rounded-control bg-status-warning-muted px-2.5 py-2 text-caption leading-relaxed text-status-warning-foreground">
          <Info aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.75} />
          <span>{t('role_editor.session_write_warning')}</span>
        </div>
      ) : null}

      {validationError ? (
        <p
          className="rounded-control bg-danger-muted px-2.5 py-1.5 text-caption text-danger"
          role="alert"
        >
          {validationError}
        </p>
      ) : null}

      {renderFooter ? (
        <div className="flex items-center justify-end gap-2 pt-1">
          <button
            type="button"
            className="h-8 rounded-control border border-border-strong bg-surface-raised px-3 text-caption font-medium text-primary hover:bg-surface-muted disabled:opacity-50"
            disabled={disabled}
            onClick={onCancel}
          >
            {t('common.cancel')}
          </button>
          <button
            type="submit"
            className="h-8 rounded-control bg-surface-inverse px-3 text-caption font-medium text-inverse hover:opacity-90 disabled:opacity-50"
            disabled={disabled}
          >
            {t('session_settings.save_role')}
          </button>
        </div>
      ) : null}
    </form>
  )
}
