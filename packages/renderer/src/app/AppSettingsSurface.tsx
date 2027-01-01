import { Suspense } from 'react'

import type {
  AppearanceConversationWidth,
  AppearanceTextSize,
  AppearanceTheme,
  WindowMaterial,
} from '@pact/contracts'

import type { useLocalTelemetry } from '../components/local-telemetry/useLocalTelemetry'
import type { useAppUpdates } from '../components/settings/updates/useAppUpdates'
import type { SettingsPage } from '../components/workspace/SettingsNavigation'
import type { useAppearanceSettings } from './useAppearanceSettings'
import type { useRemoteControl } from './useRemoteControl'
import type { useRuntimePreparationFlow } from './useSessionSettingsFlow'

import {
  AboutUpdatesView,
  AgentClisSettingsView,
  AppearanceSettingsView,
  DefaultSessionSettingsView,
  LAZY_SURFACE_FALLBACK,
  LocalTelemetrySettingsView,
  RemoteControlSettingsView,
  ShortcutsSettingsView,
  SkillsSettingsView,
} from './lazy-views'

export interface AppSettingsSurfaceProps {
  readonly page: SettingsPage
  readonly runtime: ReturnType<typeof useRuntimePreparationFlow>
  readonly updates: ReturnType<typeof useAppUpdates>
  readonly appearance: ReturnType<typeof useAppearanceSettings>
  readonly remoteControl: ReturnType<typeof useRemoteControl>
  readonly localTelemetry: ReturnType<typeof useLocalTelemetry>
  readonly diagnosticsUnavailable: boolean
}

export function AppSettingsSurface({
  page,
  runtime,
  updates,
  appearance,
  remoteControl,
  localTelemetry,
  diagnosticsUnavailable,
}: AppSettingsSurfaceProps): React.JSX.Element {
  return (
    <Suspense fallback={LAZY_SURFACE_FALLBACK}>
      {page === 'updates' ? (
        <AboutUpdatesView
          appInfo={runtime.appInfo}
          state={updates.state}
          busy={updates.busy}
          error={updates.error}
          onCheck={() => void updates.check()}
          onRetry={() => void updates.retry()}
          onAutoCheckChange={(value) => void updates.setAutoCheck(value)}
        />
      ) : page === 'appearance' ? (
        <AppearanceSettingsView
          settings={appearance.settings}
          effective={appearance.snapshot?.effective}
          loading={appearance.loading}
          saving={appearance.saving}
          loadError={appearance.loadError}
          saveError={appearance.saveError}
          onThemeChange={(theme: AppearanceTheme) => void appearance.save('update', { theme })}
          onTextSizeChange={(textSize: AppearanceTextSize) =>
            void appearance.save('update', { textSize })
          }
          onConversationWidthChange={(conversationWidth: AppearanceConversationWidth) =>
            void appearance.save('update', { conversationWidth })
          }
          onMaterialChange={(windowMaterial: WindowMaterial) =>
            void appearance.save('update', { windowMaterial })
          }
          onMaterialOpacityPreview={(materialOpacity) => appearance.setPreview({ materialOpacity })}
          onMaterialOpacityCommit={appearance.saveMaterialOpacity}
          onReset={() => void appearance.save('reset')}
          onRetry={appearance.retry}
          platform={runtime.appInfo?.platform}
        />
      ) : page === 'shortcuts' ? (
        <ShortcutsSettingsView />
      ) : page === 'remote-control' ? (
        <RemoteControlSettingsView flow={remoteControl} />
      ) : page === 'local-telemetry' && localTelemetry.enabled ? (
        <LocalTelemetrySettingsView
          telemetry={localTelemetry}
          diagnosticsUnavailable={diagnosticsUnavailable}
        />
      ) : page === 'skills' ? (
        <SkillsSettingsView isRemoteActive={remoteControl.isRemoteActive} />
      ) : page === 'agent-clis' ? (
        <AgentClisSettingsView
          localPreparation={runtime.localPreparation}
          localLoading={runtime.localLoading}
          localLoadError={runtime.localLoadError}
          activeHostKey={remoteControl.activeHostKey}
          activeRemotePreparation={remoteControl.isRemoteActive ? runtime.preparation : undefined}
          activeRemoteLoading={runtime.activeRemoteLoading}
          activeRemoteLoadError={runtime.activeRemoteLoadError}
          addedHosts={remoteControl.status?.relayConfigured ? remoteControl.status.addedHosts : []}
          choosingAgent={runtime.choosingAgent}
          togglingAgent={runtime.togglingAgent}
          resettingAgent={runtime.resettingAgent}
          checkingAgents={runtime.checkingAgents}
          refreshingAll={runtime.refreshingAll}
          actionError={runtime.actionError}
          onClearActionError={runtime.clearActionError}
          onRetryLocalHydration={runtime.retryLocalHydration}
          onRetryActiveRemote={runtime.refetchRuntimePreparation}
          onCheckAllLocal={() => runtime.recheckLocalAgents({ refreshShellPath: true })}
          onCheckOneLocal={(agentId) =>
            runtime.recheckLocalAgents({ agentIds: [agentId], refreshShellPath: true })
          }
          onSetAgentEnabled={(agentId, enabled) => runtime.setRuntimeAgentEnabled(agentId, enabled)}
          onChooseExecutable={(agentId) => runtime.chooseRuntimeExecutable(agentId)}
          onResetExecutablePath={(agentId) => runtime.resetRuntimeExecutablePath(agentId)}
        />
      ) : page === 'session-defaults' ? (
        <DefaultSessionSettingsView
          key={
            runtime.defaultSessionSettings.editorState?.current?.updatedAt ?? 'default-session-new'
          }
          editorState={runtime.defaultSessionSettings.editorState}
          runtimePreparation={runtime.localPreparation}
          loading={runtime.defaultSessionSettings.loading}
          saving={runtime.defaultSessionSettings.saving}
          saveError={runtime.defaultSessionSettings.saveError}
          loadError={runtime.defaultSessionSettings.loadError}
          firstUse={false}
          onRetry={() => runtime.defaultSessionSettings.retry()}
          onSave={(nextSettings, options) =>
            void runtime.saveDefaultSessionSettings(nextSettings, options)
          }
        />
      ) : null}
    </Suspense>
  )
}
