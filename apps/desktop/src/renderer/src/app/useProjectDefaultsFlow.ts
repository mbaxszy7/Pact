import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'

import type {
  AppError,
  DefaultSessionSettings,
  Project,
  ProjectSessionDefaultsEditorState,
  RuntimePreparation,
} from '@pact/contracts'

import { localizeAppError } from '../components/runtime-preparation/runtime-cli-format'
import { useI18n } from '../i18n/LocaleProvider'
import {
  projectCatalogQueryKeys,
  sessionWorkspaceQueryKeys,
  unwrapRpcResult,
} from '../query-client'

const projectDefaultsQueryKeys = {
  editor: (hostKey: string, projectId: string) =>
    ['project-session-defaults', 'editor', hostKey, projectId] as const,
  runtimePreparation: (hostKey: string) =>
    ['project-session-defaults', 'runtime-preparation', hostKey] as const,
}

export interface ProjectDefaultsFlow {
  editingProjectId: string | undefined
  editingTargetHostKey: string
  editingProjectSnapshot: Project | undefined
  targetRuntimePreparation: RuntimePreparation | undefined
  editorState: ProjectSessionDefaultsEditorState | undefined
  loading: boolean
  saving: boolean
  resetting: boolean
  loadError: string | undefined
  saveError: string | undefined
  open: (
    projectId: string,
    options?: { returnToCreate?: boolean; targetHostKey?: string; project?: Project },
  ) => void
  close: () => { returnToCreateProjectId?: string; returnToCreateHostKey?: string }
  clear: () => void
  retry: () => void
  save: (
    projectId: string,
    projectName: string,
    settings: DefaultSessionSettings,
    options?: { confirmedFullAccess?: boolean | undefined; targetHostKey?: string | undefined },
  ) => Promise<boolean>
  reset: (projectId: string, projectName: string, targetHostKey?: string) => Promise<boolean>
}

function targetMutationKey(hostKey: string, projectId: string): string {
  return `${hostKey}:${projectId}`
}

export function useProjectDefaultsFlow({
  onNotice,
  onRemoteProjectDefaultsChanged,
}: {
  onNotice?: (message: string) => void
  onRemoteProjectDefaultsChanged?: (hostId: string, projectId: string, customized: boolean) => void
}): ProjectDefaultsFlow {
  const { t, tKey } = useI18n()
  const queryClient = useQueryClient()
  const [editingProjectId, setEditingProjectId] = useState<string | undefined>()
  const [editingTargetHostKey, setEditingTargetHostKey] = useState<string>('local')
  const [editingProjectSnapshot, setEditingProjectSnapshot] = useState<Project | undefined>()
  const [returnToCreate, setReturnToCreate] = useState(false)
  const [mutationsByTarget, setMutationsByTarget] = useState<
    Readonly<
      Record<
        string,
        {
          readonly opId: number
          readonly kind: 'saving' | 'resetting'
          readonly uncertain: boolean
        }
      >
    >
  >({})
  const mutationsRef = useRef<
    Map<
      string,
      {
        readonly opId: number
        readonly kind: 'saving' | 'resetting'
        readonly uncertain: boolean
      }
    >
  >(new Map())
  const nextOpIdRef = useRef(0)
  const [scopedSaveErrors, setScopedSaveErrors] = useState<
    Readonly<Record<string, AppError | string>>
  >({})
  const editorEpochRef = useRef(0)

  const publishMutations = (): void => {
    setMutationsByTarget(Object.fromEntries(mutationsRef.current))
  }

  const setTargetMutation = (
    key: string,
    entry:
      | {
          readonly opId: number
          readonly kind: 'saving' | 'resetting'
          readonly uncertain: boolean
        }
      | undefined,
  ): void => {
    if (!entry) {
      mutationsRef.current.delete(key)
    } else {
      mutationsRef.current.delete(key)
      mutationsRef.current.set(key, entry)
      if (mutationsRef.current.size > 64) {
        const oldest = mutationsRef.current.keys().next().value
        if (oldest !== undefined) mutationsRef.current.delete(oldest)
      }
    }
    publishMutations()
  }

  const setTargetError = (key: string, error: AppError | string | undefined): void => {
    setScopedSaveErrors((cur) => {
      if (error === undefined) {
        if (!(key in cur)) return cur
        const { [key]: _omitted, ...rest } = cur
        return rest
      }
      return { ...cur, [key]: error }
    })
  }

  const editorQuery = useQuery({
    queryKey: projectDefaultsQueryKeys.editor(editingTargetHostKey, editingProjectId ?? ''),
    queryFn: async () => {
      if (
        !editingProjectId ||
        typeof window.pact?.getProjectSessionDefaultsEditorState !== 'function'
      ) {
        throw new Error(t('project_defaults.error.load'))
      }
      return unwrapRpcResult(
        await window.pact.getProjectSessionDefaultsEditorState({
          projectId: editingProjectId,
          ...(editingTargetHostKey !== 'local' ? { targetHostKey: editingTargetHostKey } : {}),
        }),
      )
    },
    enabled: Boolean(editingProjectId),
    retry: 0,
    staleTime: 0,
  })

  const remotePrepQuery = useQuery({
    queryKey: projectDefaultsQueryKeys.runtimePreparation(editingTargetHostKey),
    queryFn: async () =>
      unwrapRpcResult(
        await window.pact.getRuntimePreparation({
          targetHostKey: editingTargetHostKey,
        }),
      ),
    enabled: Boolean(editingProjectId && editingTargetHostKey.startsWith('remote:')),
    retry: 0,
    staleTime: 15_000,
  })

  const open = (
    projectId: string,
    options?: { returnToCreate?: boolean; targetHostKey?: string; project?: Project },
  ): void => {
    editorEpochRef.current += 1
    const hostKey = options?.targetHostKey ?? 'local'
    setTargetError(targetMutationKey(hostKey, projectId), undefined)
    setReturnToCreate(Boolean(options?.returnToCreate))
    setEditingTargetHostKey(hostKey)
    setEditingProjectSnapshot(options?.project)
    setEditingProjectId(projectId)
  }

  const close = (): { returnToCreateProjectId?: string; returnToCreateHostKey?: string } => {
    editorEpochRef.current += 1
    const projectId = returnToCreate ? editingProjectId : undefined
    const hostKey = editingTargetHostKey
    if (editingProjectId) {
      setTargetError(targetMutationKey(hostKey, editingProjectId), undefined)
    }
    setEditingProjectId(undefined)
    setEditingTargetHostKey('local')
    setEditingProjectSnapshot(undefined)
    setReturnToCreate(false)
    return projectId ? { returnToCreateProjectId: projectId, returnToCreateHostKey: hostKey } : {}
  }

  const clear = (): void => {
    editorEpochRef.current += 1
    if (editingProjectId) {
      setTargetError(targetMutationKey(editingTargetHostKey, editingProjectId), undefined)
    }
    setEditingProjectId(undefined)
    setEditingTargetHostKey('local')
    setEditingProjectSnapshot(undefined)
    setReturnToCreate(false)
  }

  const invalidateAfterMutation = (hostKey: string, projectId: string): void => {
    if (hostKey === 'local') {
      void queryClient.invalidateQueries({ queryKey: projectCatalogQueryKeys.catalog })
      void queryClient.invalidateQueries({
        queryKey: sessionWorkspaceQueryKeys.creation(projectId),
      })
    }
    void queryClient.invalidateQueries({
      queryKey: projectDefaultsQueryKeys.editor(hostKey, projectId),
    })
  }

  const verifyPendingUncertain = async (
    hostKey: string,
    projectId: string,
    opId: number,
    kind: 'saving' | 'resetting',
  ): Promise<boolean> => {
    if (typeof window.pact?.getProjectSessionDefaultsEditorState !== 'function') return false
    const key = targetMutationKey(hostKey, projectId)
    setTargetMutation(key, { opId, kind, uncertain: false })
    const check = await window.pact
      .getProjectSessionDefaultsEditorState({
        projectId,
        ...(hostKey !== 'local' ? { targetHostKey: hostKey } : {}),
      })
      .catch(
        () =>
          ({
            ok: false,
            error: { code: 'UNCERTAIN' as const, message: t('project_defaults.error.load') },
          }) as const,
      )
    if (!check.ok) {
      if (mutationsRef.current.get(key)?.opId === opId) {
        setTargetMutation(key, { opId, kind, uncertain: true })
        setTargetError(key, check.error)
      }
      return false
    }
    queryClient.setQueryData<ProjectSessionDefaultsEditorState>(
      projectDefaultsQueryKeys.editor(hostKey, projectId),
      check.value,
    )
    if (hostKey.startsWith('remote:')) {
      onRemoteProjectDefaultsChanged?.(
        hostKey.slice('remote:'.length),
        projectId,
        check.value.mode === 'custom',
      )
    }
    return true
  }

  const save = async (
    projectId: string,
    projectName: string,
    settings: DefaultSessionSettings,
    options?: { confirmedFullAccess?: boolean | undefined; targetHostKey?: string | undefined },
  ): Promise<boolean> => {
    const hostKey = options?.targetHostKey ?? editingTargetHostKey
    const key = targetMutationKey(hostKey, projectId)
    const existing = mutationsRef.current.get(key)
    if (existing && !existing.uncertain) return false
    if (typeof window.pact?.saveProjectSessionDefaults !== 'function') return false
    const opId = ++nextOpIdRef.current
    const startEpoch = editorEpochRef.current
    if (existing?.uncertain) {
      const verified = await verifyPendingUncertain(hostKey, projectId, opId, 'saving')
      if (!verified) return false
    } else {
      setTargetMutation(key, { opId, kind: 'saving', uncertain: false })
    }
    setTargetError(key, undefined)
    let keepUncertain = false
    try {
      const result = await window.pact
        .saveProjectSessionDefaults({
          projectId,
          settings,
          ...(hostKey !== 'local' ? { targetHostKey: hostKey } : {}),
          ...(options?.confirmedFullAccess ? { confirmedFullAccess: true } : {}),
        })
        .catch(
          () =>
            ({
              ok: false,
              error: { code: 'UNCERTAIN' as const, message: t('project_defaults.error.save') },
            }) as const,
        )
      if (!result.ok) {
        if (result.error.code === 'UNCERTAIN') {
          keepUncertain = true
          if (mutationsRef.current.get(key)?.opId === opId) {
            setTargetMutation(key, { opId, kind: 'saving', uncertain: true })
          }
        }
        if (startEpoch === editorEpochRef.current) {
          setTargetError(key, result.error)
        }
        return false
      }
      queryClient.setQueryData<ProjectSessionDefaultsEditorState>(
        projectDefaultsQueryKeys.editor(hostKey, projectId),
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
      if (hostKey.startsWith('remote:')) {
        onRemoteProjectDefaultsChanged?.(
          hostKey.slice('remote:'.length),
          projectId,
          result.value.mode === 'custom',
        )
      }
      invalidateAfterMutation(hostKey, projectId)
      onNotice?.(t('project_defaults.saved_toast', { project: projectName }))
      return true
    } catch {
      if (startEpoch === editorEpochRef.current) {
        setTargetError(key, t('project_defaults.error.save'))
      }
      return false
    } finally {
      if (!keepUncertain && mutationsRef.current.get(key)?.opId === opId) {
        setTargetMutation(key, undefined)
      }
    }
  }

  const reset = async (
    projectId: string,
    projectName: string,
    targetHostKey?: string,
  ): Promise<boolean> => {
    const hostKey = targetHostKey ?? editingTargetHostKey
    const key = targetMutationKey(hostKey, projectId)
    const existing = mutationsRef.current.get(key)
    if (existing && !existing.uncertain) return false
    if (typeof window.pact?.resetProjectSessionDefaults !== 'function') return false
    const opId = ++nextOpIdRef.current
    const startEpoch = editorEpochRef.current
    if (existing?.uncertain) {
      const verified = await verifyPendingUncertain(hostKey, projectId, opId, 'resetting')
      if (!verified) return false
    } else {
      setTargetMutation(key, { opId, kind: 'resetting', uncertain: false })
    }
    setTargetError(key, undefined)
    let keepUncertain = false
    try {
      const result = await window.pact
        .resetProjectSessionDefaults({
          projectId,
          ...(hostKey !== 'local' ? { targetHostKey: hostKey } : {}),
        })
        .catch(
          () =>
            ({
              ok: false,
              error: { code: 'UNCERTAIN' as const, message: t('project_defaults.error.reset') },
            }) as const,
        )
      if (!result.ok) {
        if (result.error.code === 'UNCERTAIN') {
          keepUncertain = true
          if (mutationsRef.current.get(key)?.opId === opId) {
            setTargetMutation(key, { opId, kind: 'resetting', uncertain: true })
          }
        }
        if (startEpoch === editorEpochRef.current) {
          setTargetError(key, result.error)
        }
        return false
      }
      queryClient.setQueryData<ProjectSessionDefaultsEditorState>(
        projectDefaultsQueryKeys.editor(hostKey, projectId),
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
      if (hostKey.startsWith('remote:')) {
        onRemoteProjectDefaultsChanged?.(hostKey.slice('remote:'.length), projectId, false)
      }
      invalidateAfterMutation(hostKey, projectId)
      onNotice?.(t('project_defaults.reset_toast', { project: projectName }))
      return true
    } catch {
      if (startEpoch === editorEpochRef.current) {
        setTargetError(key, t('project_defaults.error.reset'))
      }
      return false
    } finally {
      if (!keepUncertain && mutationsRef.current.get(key)?.opId === opId) {
        setTargetMutation(key, undefined)
      }
    }
  }

  const currentKey = editingProjectId
    ? targetMutationKey(editingTargetHostKey, editingProjectId)
    : undefined
  const activeEntry = currentKey ? mutationsByTarget[currentKey] : undefined
  const currentMutation = activeEntry && !activeEntry.uncertain ? activeEntry : undefined
  const currentError = currentKey ? scopedSaveErrors[currentKey] : undefined

  return {
    editingProjectId,
    editingTargetHostKey,
    editingProjectSnapshot,
    targetRuntimePreparation: editingTargetHostKey.startsWith('remote:')
      ? remotePrepQuery.data
      : undefined,
    editorState: editingProjectId ? editorQuery.data : undefined,
    loading: editorQuery.isFetching,
    saving: currentMutation?.kind === 'saving',
    resetting: currentMutation?.kind === 'resetting',
    loadError: localizeAppError(editorQuery.error ?? undefined, tKey, t),
    saveError: localizeAppError(currentError, tKey, t),
    open,
    close,
    clear,
    retry: () => void editorQuery.refetch(),
    save,
    reset,
  }
}
