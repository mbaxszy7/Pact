import type { I18nRuntime } from '@pact/i18n'

import {
  hasActiveWritableRole,
  sessionPermissionModeSchema,
  type DefaultSessionSettings,
  type RuntimeAgentId,
  type SessionPermissionMode,
} from '@pact/contracts'

import { useI18n } from '../../../i18n/LocaleProvider'
import { SettingsSelect } from './SettingsSelect'

function resolveEffectivePermissionMode(
  permissionMode: SessionPermissionMode | undefined,
  leadAgentId: RuntimeAgentId,
): SessionPermissionMode {
  return permissionMode ?? (leadAgentId === 'codex' ? 'native' : 'ask')
}

export function formatDefaultPermissionLabel(
  permissionMode: SessionPermissionMode | undefined,
  leadAgentId: RuntimeAgentId,
  t: I18nRuntime['t'],
): string {
  const effective = resolveEffectivePermissionMode(permissionMode, leadAgentId)
  if (effective === 'native') return t('session_settings.default_permission_native')
  if (effective === 'auto') return t('session_settings.default_permission_auto')
  if (effective === 'full') return t('session_settings.default_permission_full')
  return t('session_settings.default_permission_ask')
}

export function settingsHaveWritableRole(settings: DefaultSessionSettings): boolean {
  return (settings.lead.capability ?? 'write') === 'write' || hasActiveWritableRole(settings.roles)
}

interface DefaultPermissionCardProps {
  idPrefix: string
  settings: DefaultSessionSettings
  disabled: boolean
  fullAccessConfirmed: boolean
  onFullAccessConfirmedChange: (confirmed: boolean) => void
  onPermissionModeChange: (mode: SessionPermissionMode) => void
}

export function DefaultPermissionCard({
  idPrefix,
  settings,
  disabled,
  fullAccessConfirmed,
  onFullAccessConfirmedChange,
  onPermissionModeChange,
}: DefaultPermissionCardProps): React.JSX.Element {
  const { t } = useI18n()
  const hasWritableRole = settingsHaveWritableRole(settings)
  const effectivePermissionMode = resolveEffectivePermissionMode(
    settings.permissionMode,
    settings.lead.agentId,
  )
  const showFullAccessConfirm = hasWritableRole && settings.permissionMode === 'full'

  return (
    <section
      data-pact-default-permission-card
      aria-labelledby={`${idPrefix}-permission-title`}
      className={`mb-section rounded-card border border-border bg-surface-raised p-panel transition-opacity ${hasWritableRole ? '' : 'opacity-50'}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-group">
        <div className="min-w-0">
          <label
            id={`${idPrefix}-permission-title`}
            htmlFor={`${idPrefix}-permission-select`}
            className="block text-body font-medium tracking-[-0.01em] text-primary"
          >
            {t('session_settings.default_permission')}
          </label>
          <p className="mt-0.5 text-caption text-secondary">
            {hasWritableRole
              ? t('session_settings.default_permission_scope')
              : t('session_settings.default_permission_all_readonly')}
          </p>
        </div>
        <div className="flex shrink-0">
          <SettingsSelect
            inline
            contentWidth
            id={`${idPrefix}-permission-select`}
            aria-label={t('session_settings.default_permission_aria')}
            value={effectivePermissionMode}
            disabled={disabled || !hasWritableRole}
            onChange={(event) => {
              const parsed = sessionPermissionModeSchema.safeParse(event.target.value)
              if (!parsed.success) return
              onPermissionModeChange(parsed.data)
            }}
          >
            <option value="native">{t('session_settings.default_permission_native')}</option>
            <option value="ask">{t('session_settings.default_permission_ask')}</option>
            <option value="auto">{t('session_settings.default_permission_auto')}</option>
            <option value="full">{t('session_settings.default_permission_full')}</option>
          </SettingsSelect>
        </div>
      </div>
      {showFullAccessConfirm ? (
        <label className="mt-3 flex cursor-pointer items-center gap-2 rounded-control border border-status-warning/35 bg-status-warning-muted px-3 py-2 text-caption text-status-warning-foreground">
          <input
            type="checkbox"
            checked={fullAccessConfirmed}
            disabled={disabled}
            onChange={(event) => onFullAccessConfirmedChange(event.target.checked)}
            className="size-3.5 shrink-0 accent-current"
          />
          <span>{t('session_settings.confirm_full_default')}</span>
        </label>
      ) : null}
    </section>
  )
}
