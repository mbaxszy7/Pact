import {
  CircleAlert,
  CircleCheck,
  CircleHelp,
  Hourglass,
  LoaderCircle,
  MessageSquare,
} from 'lucide-react'

import type { NativeQuitSessionRow } from '@pact/contracts'
import type { I18nRuntime } from '@pact/i18n'

import { createI18n } from '@pact/i18n/renderer'

import { useI18n } from '../../i18n/LocaleProvider'

const defaultI18n = createI18n('en')

function nativeSessionStateLabel(
  state: NativeQuitSessionRow['state'],
  t: I18nRuntime['t'] = defaultI18n.t,
): string {
  const labels: Record<NativeQuitSessionRow['state'], string> = {
    preparing: t('native_ui.state.preparing'),
    running: t('native_ui.state.running'),
    recovering: t('native_ui.state.recovering'),
    unsettled: t('native_ui.state.unsettled'),
    approval: t('native_ui.state.approval'),
    input: t('native_ui.state.input'),
    attention: t('native_ui.state.attention'),
    idle: t('native_ui.state.idle'),
  }
  return labels[state]
}

export function NativeSessionState({
  state,
}: {
  state: NativeQuitSessionRow['state']
}): React.JSX.Element {
  const { t } = useI18n()
  const Icon =
    state === 'preparing'
      ? Hourglass
      : state === 'running' || state === 'recovering'
        ? LoaderCircle
        : state === 'approval'
          ? CircleHelp
          : state === 'input'
            ? MessageSquare
            : state === 'attention' || state === 'unsettled'
              ? CircleAlert
              : CircleCheck
  return (
    <span className="pact-native-session-state text-caption text-secondary">
      <Icon aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.75} />
      {nativeSessionStateLabel(state, t)}
    </span>
  )
}
