import { ShieldQuestion } from 'lucide-react'
import { useState } from 'react'

import {
  agentDisplayName,
  LEAD_ROLE_ID,
  type NativePermissionDecision,
  type NativePermissionRequest,
  type RoleId,
  type RoleSlug,
  type RuntimeAgentId,
} from '@pact/contracts'

import { useI18n } from '../../i18n/LocaleProvider'
import { ScrollArea } from '../ui/ScrollArea'
import { speakerCrestClasses } from './conversation-view-helpers'
import { useNativeInteractionDetails } from './useNativeInteractionDetails'

function focusConfirmationCancel(button: HTMLButtonElement | null): void {
  button?.focus()
}

export function NativePermissionCard({
  request,
  agentId,
  operationId,
  roleId,
  roleSlug,
  roleDisplayName,
  docked = false,
  onRespond,
}: {
  request: NativePermissionRequest
  agentId: RuntimeAgentId
  operationId: string
  roleId?: RoleId | undefined
  roleSlug?: RoleSlug | undefined
  roleDisplayName?: string | undefined
  docked?: boolean | undefined
  onRespond: (
    operationId: string,
    permissionId: string,
    decision: NativePermissionDecision,
  ) => Promise<boolean>
}): React.JSX.Element {
  const { t } = useI18n()
  const [responding, setResponding] = useState(false)
  const [confirming, setConfirming] = useState<string | null>(null)
  const reader = useNativeInteractionDetails(operationId, request.id)
  const details = reader.details?.kind === 'approval' ? reader.details : undefined
  const actions = details?.actions ?? []
  const confirmation = actions.find((action) => action.id === confirming)
  const respond = (decision: NativePermissionDecision): void => {
    if (responding) return
    setResponding(true)
    void onRespond(operationId, request.id, decision).finally(() => setResponding(false))
  }
  const agentName = agentDisplayName(agentId)
  const isSpecialistRole = Boolean(
    (roleSlug || roleDisplayName) && (!roleId || roleId !== LEAD_ROLE_ID),
  )
  const specialistCrest = isSpecialistRole && roleSlug ? `@${roleSlug}` : undefined
  const heading =
    isSpecialistRole && !specialistCrest && roleDisplayName
      ? confirmation
        ? t('conversation.native_permission.role_confirm_heading', {
            role: roleDisplayName,
            agent: agentName,
          })
        : t('conversation.native_permission.role_needs_approval', {
            role: roleDisplayName,
            agent: agentName,
          })
      : confirmation
        ? t('conversation.native_permission.confirm_heading', { agent: agentName })
        : t('conversation.native_permission.needs_approval', { agent: agentName })

  return (
    <section
      className={
        docked
          ? 'rounded-panel border border-status-warning/35 bg-surface-raised p-3 text-caption shadow-xs'
          : 'mt-group rounded-message border border-border bg-surface-raised p-group text-caption'
      }
      aria-label={t('conversation.native_permission.aria', { agent: agentName })}
      data-pact-native-permission={request.id}
      data-pact-native-permission-role={roleSlug}
      aria-busy={responding}
    >
      <div className="flex items-start gap-2">
        <ShieldQuestion
          aria-hidden="true"
          className="mt-0.5 size-4 shrink-0 text-status-warning-foreground"
          strokeWidth={1.75}
        />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-1.5">
            {specialistCrest ? (
              <span
                className={`inline-flex h-5 shrink-0 items-center gap-1 rounded-pill px-2 text-[11px] font-medium ${speakerCrestClasses(agentId)}`}
              >
                <span aria-hidden="true" className="size-1.5 rounded-full bg-current" />
                <span>{specialistCrest}</span>
              </span>
            ) : null}
            <p className="font-medium text-primary">{heading}</p>
          </div>
          {!confirmation ? (
            <p className="mt-1 break-words text-primary">
              {details?.title ??
                (reader.loading
                  ? t('conversation.native_permission.loading')
                  : t('conversation.native_permission.unavailable'))}
            </p>
          ) : null}
          {!confirmation && details?.detail ? (
            <ScrollArea
              as="pre"
              inset="compact"
              className="mt-2 max-h-36 rounded-control border border-border/70 bg-code-surface px-2.5 py-1.5"
              viewportClassName="m-0 whitespace-pre-wrap break-words font-mono text-code text-secondary"
            >
              {details.detail}
            </ScrollArea>
          ) : null}
        </div>
      </div>
      {reader.error ? (
        <p className="mt-2 text-secondary" role="alert">
          {reader.error}
          <button
            type="button"
            className="ml-2 cursor-pointer rounded-control px-2 font-medium text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus"
            onClick={reader.retry}
          >
            {t('common.retry')}
          </button>
        </p>
      ) : null}
      {!confirmation ? (
        <div className="mt-group flex flex-wrap justify-end gap-2">
          {actions.map((action) => (
            <button
              key={action.id}
              type="button"
              disabled={responding}
              onClick={() => {
                if (action.confirmation || action.kind === 'rule') setConfirming(action.id)
                else respond(action.id)
              }}
              className={
                action.kind === 'allow' && !details?.defaultToNo
                  ? 'primary-action-button'
                  : 'min-h-8 cursor-pointer rounded-control border border-border px-3 py-1 text-primary hover:bg-surface-muted focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-50'
              }
            >
              {action.label}
            </button>
          ))}
        </div>
      ) : null}
      {confirmation ? (
        <fieldset
          className="mt-group"
          aria-label={t('conversation.native_permission.confirm_scope_aria')}
        >
          <p className="whitespace-pre-wrap break-words text-primary">
            {confirmation.confirmation}
          </p>
          {confirmation.scope ? (
            <ScrollArea
              as="pre"
              inset="compact"
              className="mt-2 max-h-48"
              viewportClassName="m-0 whitespace-pre-wrap break-words font-mono text-code text-secondary"
            >
              {confirmation.scope}
            </ScrollArea>
          ) : null}
          <div className="mt-group flex flex-wrap justify-end gap-2">
            <button
              type="button"
              ref={focusConfirmationCancel}
              disabled={responding}
              onClick={() => setConfirming(null)}
              className="h-8 cursor-pointer rounded-control px-3 text-secondary hover:bg-surface-muted hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-50"
            >
              {t('conversation.native_permission.back')}
            </button>
            <button
              type="button"
              disabled={responding}
              onClick={() => respond(confirmation.id)}
              className="primary-action-button"
            >
              {t('conversation.native_permission.confirm_action')}
            </button>
          </div>
        </fieldset>
      ) : null}
    </section>
  )
}
