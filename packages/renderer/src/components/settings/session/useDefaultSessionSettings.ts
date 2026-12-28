import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'

import {
  resolveConfiguredAgents,
  type AppError,
  type DefaultSessionSettings,
  type DefaultSessionSettingsEditorState,
  type RequestedAgentsInput,
} from '@pact/contracts'

import { useI18n } from '../../../i18n/LocaleProvider'
import { defaultSessionSettingsQueryKeys, unwrapRpcResult } from '../../../query-client'
import { localizeAppError } from '../../runtime-preparation/runtime-cli-format'
import { isUnloadedPairCatalog } from './SessionSettingsFields'

interface DefaultSessionSettingsFlow {
  editorState: DefaultSessionSettingsEditorState | undefined
  loading: boolean
  saving: boolean
  loadError: string | undefined
  saveError: string | undefined
  retry(): void
  save(
    settings: DefaultSessionSettings,
    options?: { confirmedFullAccess?: boolean | undefined },
  ): Promise<boolean>
}

export function useDefaultSessionSettings(
  enabled: boolean,
  initialRequestedAgents?: RequestedAgentsInput,
): DefaultSessionSettingsFlow {
  const { t, tKey } = useI18n()
  const queryClient = useQueryClient()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<AppError | string | undefined>()
  const editorStateQuery = useQuery({
    queryKey: defaultSessionSettingsQueryKeys.editor,
    queryFn: async () =>
      unwrapRpcResult(
        await window.pact.getDefaultSessionSettingsEditorState(
          initialRequestedAgents && initialRequestedAgents.length > 0
            ? initialRequestedAgents
            : undefined,
        ),
      ),
    enabled,
    retry: 0,
    staleTime: 0,
  })

  const save = async (
    settings: DefaultSessionSettings,
    options?: { confirmedFullAccess?: boolean | undefined },
  ): Promise<boolean> => {
    if (saving) return false
    setSaving(true)
    setSaveError(undefined)
    try {
      const result = await window.pact.saveDefaultSessionSettings({
        settings,
        ...(options?.confirmedFullAccess ? { confirmedFullAccess: true } : {}),
      })
      if (!result.ok) {
        setSaveError(result.error)
        return false
      }
      let shouldRefetchCatalogs = false
      queryClient.setQueryData<DefaultSessionSettingsEditorState>(
        defaultSessionSettingsQueryKeys.editor,
        (current) => {
          if (!current) return current
          const configuredAgents = resolveConfiguredAgents(result.value.settings)
          shouldRefetchCatalogs = configuredAgents.some((agentId) =>
            isUnloadedPairCatalog(current.modelCatalogs[agentId]),
          )
          return { ...current, current: result.value }
        },
      )
      if (shouldRefetchCatalogs) {
        void queryClient.invalidateQueries({ queryKey: defaultSessionSettingsQueryKeys.editor })
      }
      return true
    } catch {
      setSaveError({
        code: 'INTERNAL',
        message: 'Couldn’t save the default settings. Try again.',
        messageKey: 'agent_clis.err.action_failed',
      })
      return false
    } finally {
      setSaving(false)
    }
  }

  return {
    editorState: editorStateQuery.data,
    loading: editorStateQuery.isFetching,
    saving,
    loadError: localizeAppError(editorStateQuery.error ?? undefined, tKey, t),
    saveError: localizeAppError(saveError, tKey, t),
    retry: () => void editorStateQuery.refetch(),
    save,
  }
}
