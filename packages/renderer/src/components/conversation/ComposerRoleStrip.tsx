import { ChevronDown, Pencil } from 'lucide-react'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  agentDisplayName,
  isConfirmedHardRuntimeFailure,
  isRuntimeAgentEnabled,
  LEAD_ROLE_ID,
  type RoleCapability,
  type RuntimeAgentId,
  type RuntimeAgentReadiness,
  type RuntimePreparation,
  type SessionLeadModelSaveInput,
  type SessionSettings,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { runtimeReadinessUnavailableReason } from '../runtime-preparation/RuntimePreparationView'
import { ScrollArea } from '../ui/ScrollArea'
import { useIsCompactMobile } from '../workspace/sidebar-row-primitives'
import { ComposerLeadModelFields } from './ComposerLeadModelFields'
import { hidePopoverSafely, speakerDotClass } from './conversation-view-helpers'

export interface ComposerRoleSummary {
  readonly id: string
  readonly slug?: string | undefined
  readonly label: string
  readonly agentId: RuntimeAgentId
  readonly cliShort: string
  readonly modelLabel: string
  readonly effortLabel?: string | undefined
  readonly capability?: RoleCapability | undefined
}

function shortCliName(agentId: RuntimeAgentId): string {
  if (agentId === 'claude') return 'Claude'
  if (agentId === 'codex') return 'Codex'
  return 'Antigravity'
}

function normalizeEffortLabel(effort: string | null | undefined): string | undefined {
  const trimmed = effort?.trim()
  return trimmed ? trimmed : undefined
}

function resolveRoleReadinessDisplay(
  agentId: RuntimeAgentId,
  readinessByAgent: ReadonlyMap<RuntimeAgentId, RuntimeAgentReadiness>,
  t: ReturnType<typeof useI18n>['t'],
): {
  isDisabledCli: boolean
  hasHardFailure: boolean
  unavailableReason: string | undefined
  dotClass: string
  dotTitle: string | undefined
} {
  const agentReadiness = readinessByAgent.get(agentId)
  const isDisabledCli = Boolean(agentReadiness && !isRuntimeAgentEnabled(agentReadiness))
  const hasHardFailure = Boolean(agentReadiness && isConfirmedHardRuntimeFailure(agentReadiness))
  const unavailableReason =
    isDisabledCli || hasHardFailure
      ? runtimeReadinessUnavailableReason(agentReadiness, t)
      : undefined
  const dotClass = hasHardFailure
    ? 'bg-status-warning ring-2 ring-status-warning-muted'
    : isDisabledCli
      ? 'bg-tertiary'
      : speakerDotClass(agentId)
  const dotTitle =
    (hasHardFailure || isDisabledCli) && unavailableReason
      ? t('onboarding.degraded.role_hard_failure', {
          agent: agentDisplayName(agentId),
          reason: unavailableReason,
        })
      : undefined
  return { isDisabledCli, hasHardFailure, unavailableReason, dotClass, dotTitle }
}

export function buildComposerRoleSummaries(
  settings: SessionSettings,
  labels: { readonly lead: string; readonly defaultModel: string },
): ComposerRoleSummary[] {
  const leadEffort = normalizeEffortLabel(settings.lead.effort)
  const items: ComposerRoleSummary[] = [
    {
      id: LEAD_ROLE_ID,
      label: labels.lead,
      agentId: settings.lead.agentId,
      cliShort: shortCliName(settings.lead.agentId),
      modelLabel: settings.lead.model ?? labels.defaultModel,
      ...(leadEffort ? { effortLabel: leadEffort } : {}),
    },
  ]
  for (const role of settings.roles) {
    if (role.retiredAt) continue
    const roleEffort = normalizeEffortLabel(role.effort)
    items.push({
      id: role.id,
      slug: role.slug,
      label: `@${role.slug}`,
      agentId: role.agentId,
      cliShort: shortCliName(role.agentId),
      modelLabel: role.model ?? labels.defaultModel,
      ...(roleEffort ? { effortLabel: roleEffort } : {}),
      capability: role.capability,
    })
  }
  return items
}

export function ComposerRoleStrip({
  sessionId,
  settings,
  settingsRevision,
  activeRunInProgress = false,
  runtimePreparation,
  disabled,
  insertDisabled,
  visible = true,
  onSaveLeadModel,
  onOpenSessionSettings,
  onOpenSetup,
  onInsertRoleMention,
}: {
  sessionId: string
  settings: SessionSettings
  settingsRevision?: number | undefined
  activeRunInProgress?: boolean | undefined
  runtimePreparation?: RuntimePreparation | undefined
  disabled?: boolean | undefined
  insertDisabled?: boolean | undefined
  visible?: boolean | undefined
  onSaveLeadModel?: ((input: SessionLeadModelSaveInput) => Promise<boolean>) | undefined
  onOpenSessionSettings?: (() => void) | undefined
  onOpenSetup?: (() => void) | undefined
  onInsertRoleMention?: ((slug: string) => void) | undefined
}): React.JSX.Element {
  const { t } = useI18n()
  const popoverId = `role-roster-${useId()}-${sessionId}`
  const anchorName = `--roster-${sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'session'}`
  const popoverRef = useRef<HTMLDivElement>(null)
  const [popoverOpen, setPopoverOpen] = useState(false)
  const readinessByAgent = useMemo(
    () =>
      new Map<RuntimeAgentId, RuntimeAgentReadiness>(
        runtimePreparation?.agents.map((agent) => [agent.agentId, agent]) ?? [],
      ),
    [runtimePreparation],
  )

  const roles = useMemo(
    () =>
      buildComposerRoleSummaries(settings, {
        lead: t('conversation.role.lead'),
        defaultModel: t('conversation.composer.roster_default_model'),
      }),
    [settings, t],
  )

  useLayoutEffect(() => {
    if (!visible) {
      hidePopoverSafely(popoverRef.current)
    }
  }, [visible])

  const leadRole = roles[0]!
  const compactMobile = useIsCompactMobile()
  const leadReadiness = resolveRoleReadinessDisplay(leadRole.agentId, readinessByAgent, t)
  const specialistCount = Math.max(0, roles.length - 1)
  const canInsertRole = Boolean(onInsertRoleMention && !insertDisabled)
  const hasAnyDisabledRole = roles.some((role) => {
    const readiness = readinessByAgent.get(role.agentId)
    return Boolean(readiness && !isRuntimeAgentEnabled(readiness))
  })

  return (
    <div
      data-pact-composer-role-strip
      aria-label={t('conversation.composer.roster_aria')}
      className="flex min-w-0 items-center"
    >
      <button
        type="button"
        popoverTarget={popoverId}
        style={{ anchorName }}
        data-pact-role-strip-trigger
        data-pact-role-strip-item={leadRole.id}
        aria-label={
          specialistCount > 0
            ? t('conversation.composer.roster_more_aria', { count: roles.length })
            : t('conversation.composer.roster_aria')
        }
        aria-expanded={popoverOpen}
        aria-haspopup="dialog"
        title={[leadRole.label, leadRole.cliShort, leadRole.modelLabel, leadRole.effortLabel]
          .filter(Boolean)
          .join(' · ')}
        className={`group pact-pressable inline-flex h-8 max-w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-caption transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus max-[699px]:gap-1 max-[699px]:px-1.5 ${popoverOpen ? 'bg-surface-muted text-primary' : 'text-secondary hover:bg-surface-muted hover:text-primary'}`}
      >
        <span
          aria-hidden="true"
          className={`size-1.5 shrink-0 rounded-full ${speakerDotClass(leadRole.agentId)}`}
        />
        <span className="shrink-0 font-medium text-primary">{leadRole.label}</span>
        <span aria-hidden="true" className="shrink-0 text-tertiary">
          ·
        </span>
        <span className="min-w-0 truncate text-secondary">{leadRole.modelLabel}</span>
        {specialistCount > 0 ? (
          <span
            data-pact-role-strip-more
            className={`shrink-0 rounded-pill px-1.5 py-0.5 text-caption leading-none font-medium tabular-nums text-secondary transition-colors ${popoverOpen ? 'bg-surface-raised' : 'bg-surface-muted group-hover:bg-surface-raised'}`}
          >
            {compactMobile
              ? `+${specialistCount}`
              : t('conversation.composer.roster_more_roles', { count: specialistCount })}
          </span>
        ) : null}
        <ChevronDown
          aria-hidden="true"
          className={`size-3 shrink-0 text-tertiary transition-transform duration-150 ${popoverOpen ? 'rotate-180' : ''}`}
          strokeWidth={1.75}
        />
      </button>

      <div
        id={popoverId}
        ref={popoverRef}
        popover="auto"
        data-pact-role-roster-popover
        aria-label={t('conversation.composer.roster_popover_aria')}
        onBeforeToggle={(event) => {
          setPopoverOpen(event.newState === 'open')
        }}
        style={{
          positionAnchor: anchorName,
          left: 'anchor(left)',
          right: 'auto',
          bottom: 'anchor(top)',
          top: 'auto',
          margin: '0 0 8px',
          width: 'min(336px, calc(100vw - 32px))',
        }}
        className="pact-composer-popover overflow-hidden p-0 text-caption"
      >
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <span className="font-medium text-secondary">
            {t('conversation.composer.roster_aria')}
          </span>
          {onOpenSessionSettings ? (
            <button
              type="button"
              data-pact-role-strip-edit
              disabled={disabled}
              aria-label={t('conversation.composer.roster_edit_aria')}
              title={t('conversation.composer.roster_edit_aria')}
              onClick={() => {
                hidePopoverSafely(popoverRef.current)
                onOpenSessionSettings()
              }}
              className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-caption font-medium text-secondary transition-colors hover:bg-row-hover hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45"
            >
              <Pencil aria-hidden="true" className="size-3" strokeWidth={1.75} />
              <span>{t('conversation.composer.roster_edit_short')}</span>
            </button>
          ) : null}
        </div>
        {onSaveLeadModel ? (
          <ComposerLeadModelFields
            sessionId={sessionId}
            settings={settings}
            settingsRevision={settingsRevision}
            activeRunInProgress={activeRunInProgress}
            disabled={disabled}
            isDisabledCli={leadReadiness.isDisabledCli}
            hasHardFailure={leadReadiness.hasHardFailure}
            unavailableReason={leadReadiness.unavailableReason}
            dotClass={leadReadiness.dotClass}
            dotTitle={leadReadiness.dotTitle}
            popoverOpen={popoverOpen}
            onSaveLeadModel={onSaveLeadModel}
            onOpenSessionSettings={onOpenSessionSettings}
            onClosePopover={() => hidePopoverSafely(popoverRef.current)}
          />
        ) : null}
        {(onSaveLeadModel ? roles.slice(1) : roles).length > 0 ? (
          <ScrollArea
            axis="y"
            inset="compact"
            className="max-h-60 p-1.5"
            viewportClassName="flex flex-col gap-0.5"
          >
            {(onSaveLeadModel ? roles.slice(1) : roles).map((role) => {
              const capabilityLabel =
                role.capability === 'write'
                  ? t('session_settings.can_edit_short')
                  : role.capability === 'read_only'
                    ? t('session_settings.read_only')
                    : undefined
              const modelMeta = role.effortLabel
                ? `${role.cliShort} · ${role.modelLabel} · ${role.effortLabel}`
                : `${role.cliShort} · ${role.modelLabel}`
              const { isDisabledCli, hasHardFailure, unavailableReason, dotClass, dotTitle } =
                resolveRoleReadinessDisplay(role.agentId, readinessByAgent, t)

              if (role.slug && canInsertRole && onInsertRoleMention && !isDisabledCli) {
                const slug = role.slug
                return (
                  <button
                    key={role.id}
                    type="button"
                    data-pact-role-roster-row={role.id}
                    data-pact-role-roster-insert={slug}
                    data-pact-role-hard-failure={hasHardFailure ? 'true' : undefined}
                    data-pact-role-disabled-cli={isDisabledCli ? 'true' : undefined}
                    aria-label={t('conversation.composer.roster_insert_role_aria', { slug })}
                    title={dotTitle}
                    onClick={() => {
                      hidePopoverSafely(popoverRef.current)
                      onInsertRoleMention(slug)
                    }}
                    className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-control px-2 py-1.5 text-left transition-colors hover:bg-row-hover focus-visible:outline-2 focus-visible:outline-focus"
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        aria-hidden="true"
                        className={`size-1.5 shrink-0 rounded-full ${dotClass}`}
                      />
                      <span className="truncate font-medium text-primary">{role.label}</span>
                      {capabilityLabel ? (
                        <span className="shrink-0 rounded bg-surface-muted px-1.5 py-0.5 text-caption leading-none text-tertiary">
                          {capabilityLabel}
                        </span>
                      ) : null}
                    </span>
                    <span
                      className={`min-w-0 truncate text-right ${hasHardFailure ? 'text-status-warning-foreground' : 'text-tertiary'}`}
                      title={dotTitle ?? modelMeta}
                    >
                      {(hasHardFailure || isDisabledCli) && unavailableReason
                        ? `${role.cliShort} · ${unavailableReason}`
                        : modelMeta}
                    </span>
                  </button>
                )
              }

              return (
                <div
                  key={role.id}
                  data-pact-role-roster-row={role.id}
                  data-pact-role-hard-failure={hasHardFailure ? 'true' : undefined}
                  data-pact-role-disabled-cli={isDisabledCli ? 'true' : undefined}
                  title={dotTitle}
                  className="flex items-center justify-between gap-2 rounded-control px-2 py-1.5"
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      aria-hidden="true"
                      className={`size-1.5 shrink-0 rounded-full ${dotClass}`}
                    />
                    <span className="truncate font-medium text-primary">{role.label}</span>
                    {capabilityLabel ? (
                      <span className="shrink-0 rounded bg-surface-muted px-1.5 py-0.5 text-caption leading-none text-tertiary">
                        {capabilityLabel}
                      </span>
                    ) : null}
                  </span>
                  <span
                    className={`min-w-0 truncate text-right ${hasHardFailure ? 'text-status-warning-foreground' : 'text-tertiary'}`}
                    title={dotTitle ?? modelMeta}
                  >
                    {(hasHardFailure || isDisabledCli) && unavailableReason
                      ? `${role.cliShort} · ${unavailableReason}`
                      : modelMeta}
                  </span>
                </div>
              )
            })}
          </ScrollArea>
        ) : null}
        {hasAnyDisabledRole && onOpenSetup ? (
          <div className="flex items-center justify-between gap-2 border-t border-border px-3 py-1.5 text-caption text-secondary">
            <span>{t('agent_clis.roster_disabled_hint')}</span>
            <button
              type="button"
              onClick={() => {
                hidePopoverSafely(popoverRef.current)
                onOpenSetup()
              }}
              className="shrink-0 cursor-pointer font-medium text-focus hover:underline focus-visible:outline-2 focus-visible:outline-focus"
            >
              {t('agent_clis.open_settings')}
            </button>
          </div>
        ) : null}
        {specialistCount > 0 && canInsertRole ? (
          <p className="border-t border-border px-3 py-1.5 text-caption text-tertiary">
            {t('conversation.composer.roster_insert_hint')}
          </p>
        ) : null}
      </div>
    </div>
  )
}
