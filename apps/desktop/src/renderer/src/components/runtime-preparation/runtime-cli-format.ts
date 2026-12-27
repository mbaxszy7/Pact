import type { AppError, RuntimeAgentReadiness, RuntimePreparation } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { isRuntimeAgentEnabled, RUNTIME_MINIMUM_VERSIONS } from '@pact/contracts'

import { RpcError } from '../../query-client'
import { formatLocalizedError, getRemoteFailure } from '../../rpc-result'

export const AGENT_CLI_META = {
  claude: {
    name: 'Claude Code',
    mark: 'C',
    markClass: 'bg-speaker-claude text-speaker-claude-foreground',
    installKey: 'onboarding.install.claude' as const,
    loginCommand: 'claude auth login',
  },
  codex: {
    name: 'Codex',
    mark: 'X',
    markClass: 'bg-speaker-codex text-speaker-codex-foreground',
    installKey: 'onboarding.install.codex' as const,
    loginCommand: 'codex login',
  },
  agy: {
    name: 'Antigravity',
    mark: 'A',
    markClass: 'bg-speaker-agy text-speaker-agy-foreground',
    installKey: 'onboarding.install.agy' as const,
    loginCommand: 'agy',
  },
} as const

export type RuntimeStatusTone = 'checking' | 'ready' | 'warning' | 'danger' | 'neutral'

export function localizeAppError(
  error: AppError | Error | string | undefined,
  tKey: I18nRuntime['tKey'],
  t?: I18nRuntime['t'],
): string | undefined {
  if (error === undefined) return undefined
  if (typeof error === 'string') return error
  const messageKey =
    error instanceof RpcError
      ? error.messageKey
      : 'messageKey' in error
        ? error.messageKey
        : undefined
  const messageParams =
    error instanceof RpcError
      ? error.messageParams
      : 'messageParams' in error
        ? error.messageParams
        : undefined
  const code = error instanceof RpcError ? error.code : 'code' in error ? error.code : undefined
  if (messageKey) {
    const translated = tKey(messageKey, messageParams)
    if (translated !== undefined) return translated
  }
  if (getRemoteFailure(error)) {
    return formatLocalizedError(error, tKey, error.message)
  }
  if (t) {
    const normalized = error.message.trim().toLowerCase()
    if (
      normalized === 'remote host is not connected.' ||
      normalized.includes('remote host is not connected') ||
      normalized.includes('host is offline') ||
      normalized.includes('disconnected')
    ) {
      return t('agent_clis.err.remote_disconnected')
    }
    if (normalized === 'project custom session defaults are no longer active.') {
      return t('session_create.error.project_defaults_inactive')
    }
    if (normalized === 'project session defaults could not be validated.') {
      return t('session_create.error.project_defaults_validation_failed')
    }
    if (code === 'TIMEOUT') {
      return t('agent_clis.err.timeout')
    }
  }
  return error.message
}

export function resolveRuntimeDetailText(
  agent: RuntimeAgentReadiness,
  t: I18nRuntime['t'],
  tKey: I18nRuntime['tKey'],
  mode: 'onboarding' | 'settings' = 'onboarding',
): string {
  if (!isRuntimeAgentEnabled(agent)) {
    return t('agent_clis.disabled_note')
  }
  if (agent.state === 'missing' && agent.detailCode === 'runtime.cli.detail.missing_auto') {
    return mode === 'settings'
      ? t('agent_clis.missing_alert')
      : t(AGENT_CLI_META[agent.agentId].installKey)
  }
  if (agent.detailCode) {
    const localized = tKey(agent.detailCode, agent.detailParams)
    if (localized !== undefined) return localized
  }
  if (agent.detail && agent.state !== 'missing') {
    return agent.detail
  }
  switch (agent.state) {
    case 'ready':
      return t('onboarding.status.ready_detail')
    case 'missing':
      if (agent.executablePath && agent.detail) return agent.detail
      return mode === 'settings'
        ? t('agent_clis.missing_alert')
        : t(AGENT_CLI_META[agent.agentId].installKey)
    case 'unsupported_version':
      return t('onboarding.status.upgrade_detail', {
        minVersion: RUNTIME_MINIMUM_VERSIONS[agent.agentId],
        agent: AGENT_CLI_META[agent.agentId].name,
      })
    case 'authentication_required':
      return agent.agentId === 'claude'
        ? t('onboarding.status.claude_auth')
        : agent.agentId === 'agy'
          ? t('onboarding.status.agy_auth')
          : t('onboarding.status.codex_auth')
    case 'startup_failed':
      return t('onboarding.status.startup_failed_detail')
    case 'cannot_verify':
      return t('onboarding.status.cannot_verify_detail')
  }
  return t('onboarding.status.unreadable_detail')
}

export function resolveRuntimeStatusPresentation(
  agent: RuntimeAgentReadiness | undefined,
  checking: boolean,
  t: I18nRuntime['t'],
  tKey: I18nRuntime['tKey'],
  mode: 'onboarding' | 'settings' = 'onboarding',
): {
  readonly label: string
  readonly detail: string
  readonly tone: RuntimeStatusTone
} {
  if (agent && !isRuntimeAgentEnabled(agent)) {
    return {
      label: t('agent_clis.status.disabled'),
      detail: t('agent_clis.disabled_note'),
      tone: 'neutral',
    }
  }
  if (checking) {
    return {
      label:
        mode === 'settings' ? t('agent_clis.status.checking') : t('onboarding.status.checking'),
      detail: t('onboarding.status.checking_detail'),
      tone: 'checking',
    }
  }
  if (!agent) {
    return {
      label: t('onboarding.status.not_checked'),
      detail: t('onboarding.status.not_checked_detail'),
      tone: 'warning',
    }
  }
  const detail = resolveRuntimeDetailText(agent, t, tKey, mode)
  switch (agent.state) {
    case 'ready':
      return {
        label: mode === 'settings' ? t('agent_clis.status.ready') : t('onboarding.status.ready'),
        detail,
        tone: 'ready',
      }
    case 'missing':
      return {
        label:
          mode === 'settings' ? t('agent_clis.status.missing') : t('onboarding.status.missing'),
        detail,
        tone: 'danger',
      }
    case 'unsupported_version':
      return {
        label:
          mode === 'settings' ? t('agent_clis.status.upgrade') : t('onboarding.status.upgrade'),
        detail,
        tone: 'warning',
      }
    case 'authentication_required':
      return {
        label:
          agent.agentId === 'claude'
            ? mode === 'settings'
              ? t('agent_clis.status.setup_required')
              : t('onboarding.status.setup_required')
            : mode === 'settings'
              ? t('agent_clis.status.signin_required')
              : t('onboarding.status.signin_required'),
        detail,
        tone: 'warning',
      }
    case 'startup_failed':
      return {
        label:
          mode === 'settings'
            ? t('agent_clis.status.startup_failed')
            : t('onboarding.status.startup_failed'),
        detail,
        tone: 'danger',
      }
    case 'cannot_verify':
      return {
        label:
          mode === 'settings'
            ? t('agent_clis.status.cannot_verify')
            : t('onboarding.status.cannot_verify'),
        detail,
        tone: 'warning',
      }
  }
  return {
    label: t('onboarding.status.cannot_verify'),
    detail: t('onboarding.status.unreadable_detail'),
    tone: 'warning',
  }
}

export function resolveLatestCheckedAt(
  preparation: RuntimePreparation | undefined,
): string | undefined {
  if (!preparation) return undefined
  let latestMs = -1
  let latestIso: string | undefined
  for (const agent of preparation.agents) {
    if (!isRuntimeAgentEnabled(agent)) continue
    // Ignore synthetic unprobed placeholders created before any probe or cache row exists.
    if (
      agent.stale === true &&
      agent.state === 'cannot_verify' &&
      !agent.detailCode &&
      !agent.executablePath
    ) {
      continue
    }
    const parsed = Date.parse(agent.checkedAt)
    if (!Number.isFinite(parsed) || parsed <= 0) continue
    if (parsed > latestMs) {
      latestMs = parsed
      latestIso = agent.checkedAt
    }
  }
  return latestIso
}

export function formatRelativeCheckedTime(
  checkedAtIso: string | undefined,
  nowMs: number,
  t: I18nRuntime['t'],
  formatters: I18nRuntime['formatters'],
): string | undefined {
  if (!checkedAtIso) return undefined
  const parsed = Date.parse(checkedAtIso)
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined
  const diffSec = Math.max(0, Math.floor((nowMs - parsed) / 1000))
  if (diffSec < 45) return t('agent_clis.checked_just_now')
  if (diffSec < 3600) {
    const minutes = Math.max(1, Math.floor(diffSec / 60))
    return t('agent_clis.checked_relative', {
      time: formatters.formatRelativeTime(-minutes, 'minute', { style: 'narrow' }),
    })
  }
  if (diffSec < 86_400) {
    const hours = Math.max(1, Math.floor(diffSec / 3600))
    return t('agent_clis.checked_relative', {
      time: formatters.formatRelativeTime(-hours, 'hour', { style: 'narrow' }),
    })
  }
  const days = Math.max(1, Math.floor(diffSec / 86_400))
  return t('agent_clis.checked_relative', {
    time: formatters.formatRelativeTime(-days, 'day', { style: 'narrow' }),
  })
}
