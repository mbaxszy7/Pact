import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'

import {
  resolveConfiguredAgents,
  type DefaultSessionSettings,
  type DefaultSessionSettingsEditorState,
  type RequestedAgentsInput,
} from '@pact/contracts'

import { defaultSessionSettingsQueryKeys, unwrapRpcResult } from '../../../query-client'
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
  const queryClient = useQueryClient()
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState<string | undefined>()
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
        setSaveError(result.error.message)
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
      setSaveError('Couldn’t save the default settings. Try again.')
      return false
    } finally {
      setSaving(false)
    }
  }

  return {
    editorState: editorStateQuery.data,
    loading: editorStateQuery.isFetching,
    saving,
    loadError: editorStateQuery.error?.message,
    saveError,
    retry: () => void editorStateQuery.refetch(),
    save,
  }
}
