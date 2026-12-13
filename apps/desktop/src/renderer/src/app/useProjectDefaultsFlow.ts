import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'

import type {
  AppError,
  DefaultSessionSettings,
  ProjectSessionDefaultsEditorState,
} from '@pact/contracts'

import { localizeAppError } from '../components/runtime-preparation/runtime-cli-format'
import { useI18n } from '../i18n/LocaleProvider'
import {
  projectCatalogQueryKeys,
  sessionWorkspaceQueryKeys,
  unwrapRpcResult,
} from '../query-client'

const projectDefaultsQueryKeys = {
  editor: (projectId: string) => ['project-session-defaults', 'editor', projectId] as const,
}

export interface ProjectDefaultsFlow {
  editingProjectId: string | undefined
  editorState: ProjectSessionDefaultsEditorState | undefined
  loading: boolean
  saving: boolean
  resetting: boolean
  loadError: string | undefined
  saveError: string | undefined
  open: (projectId: string, options?: { returnToCreate?: boolean }) => void
  close: () => { returnToCreateProjectId?: string }
  clear: () => void
  retry: () => void
  save: (
    projectId: string,
    projectName: string,
    settings: DefaultSessionSettings,
    options?: { confirmedFullAccess?: boolean | undefined },
  ) => Promise<boolean>
  reset: (projectId: string, projectName: string) => Promise<boolean>
}

export function useProjectDefaultsFlow({
  onNotice,
}: {
  onNotice?: (message: string) => void
}): ProjectDefaultsFlow {
  const { t, tKey } = useI18n()
  const queryClient = useQueryClient()
  const [editingProjectId, setEditingProjectId] = useState<string | undefined>()
  const [returnToCreate, setReturnToCreate] = useState(false)
  const [saving, setSaving] = useState(false)
  const [resetting, setResetting] = useState(false)
  const [saveError, setSaveError] = useState<AppError | string | undefined>()

  const editorQuery = useQuery({
    queryKey: projectDefaultsQueryKeys.editor(editingProjectId ?? ''),
    queryFn: async () => {
      if (
        !editingProjectId ||
        typeof window.pact?.getProjectSessionDefaultsEditorState !== 'function'
      ) {
        throw new Error(t('project_defaults.error.load'))
      }
      return unwrapRpcResult(
        await window.pact.getProjectSessionDefaultsEditorState({ projectId: editingProjectId }),
      )
    },
    enabled: Boolean(editingProjectId),
    retry: 0,
    staleTime: 0,
  })

  const open = (projectId: string, options?: { returnToCreate?: boolean }): void => {
    setSaveError(undefined)
    setReturnToCreate(Boolean(options?.returnToCreate))
    setEditingProjectId(projectId)
  }

  const close = (): { returnToCreateProjectId?: string } => {
    const projectId = returnToCreate ? editingProjectId : undefined
    setEditingProjectId(undefined)
    setReturnToCreate(false)
    setSaveError(undefined)
    return projectId ? { returnToCreateProjectId: projectId } : {}
  }

  const clear = (): void => {
    setEditingProjectId(undefined)
    setReturnToCreate(false)
    setSaveError(undefined)
  }

  const invalidateAfterMutation = (projectId: string): void => {
    void queryClient.invalidateQueries({ queryKey: projectCatalogQueryKeys.catalog })
    void queryClient.invalidateQueries({ queryKey: sessionWorkspaceQueryKeys.creation(projectId) })
    void queryClient.invalidateQueries({ queryKey: projectDefaultsQueryKeys.editor(projectId) })
  }

  const save = async (
    projectId: string,
    projectName: string,
    settings: DefaultSessionSettings,
    options?: { confirmedFullAccess?: boolean | undefined },
  ): Promise<boolean> => {
    if (saving || resetting) return false
    if (typeof window.pact?.saveProjectSessionDefaults !== 'function') return false
    setSaving(true)
    setSaveError(undefined)
    try {
      const result = await window.pact.saveProjectSessionDefaults({
        projectId,
        settings,
        ...(options?.confirmedFullAccess ? { confirmedFullAccess: true } : {}),
      })
      if (!result.ok) {
        setSaveError(result.error)
        return false
      }
      queryClient.setQueryData<ProjectSessionDefaultsEditorState>(
        projectDefaultsQueryKeys.editor(projectId),
        (current) =>
          current
            ? {
                ...current,
                mode: result.value.mode,
                projectOverride: result.value.projectOverride,
                effective: result.value.effective,
              }
            : current,
      )
      invalidateAfterMutation(projectId)
      onNotice?.(t('project_defaults.saved_toast', { project: projectName }))
      return true
    } catch {
      setSaveError(t('project_defaults.error.save'))
      return false
    } finally {
      setSaving(false)
    }
  }

  const reset = async (projectId: string, projectName: string): Promise<boolean> => {
    if (saving || resetting) return false
    if (typeof window.pact?.resetProjectSessionDefaults !== 'function') return false
    setResetting(true)
    setSaveError(undefined)
    try {
      const result = await window.pact.resetProjectSessionDefaults({ projectId })
      if (!result.ok) {
        setSaveError(result.error)
        return false
      }
      queryClient.setQueryData<ProjectSessionDefaultsEditorState>(
        projectDefaultsQueryKeys.editor(projectId),
        (current) =>
          current
            ? {
                ...current,
                mode: result.value.mode,
                projectOverride: undefined,
                effective: result.value.effective,
              }
            : current,
      )
      invalidateAfterMutation(projectId)
      onNotice?.(t('project_defaults.reset_toast', { project: projectName }))
      return true
    } catch {
      setSaveError(t('project_defaults.error.reset'))
      return false
    } finally {
      setResetting(false)
    }
  }

  return {
    editingProjectId,
    editorState: editingProjectId ? editorQuery.data : undefined,
    loading: editorQuery.isFetching,
    saving,
    resetting,
    loadError: localizeAppError(editorQuery.error ?? undefined, tKey, t),
    saveError: localizeAppError(saveError, tKey, t),
    open,
    close,
    clear,
    retry: () => void editorQuery.refetch(),
    save,
    reset,
  }
}
