import { createElement, lazy } from 'react'

import { LazySurfaceSkeleton } from '../components/ui/LazySurfaceSkeleton'

export const LAZY_SURFACE_FALLBACK = createElement(LazySurfaceSkeleton, { variant: 'page' })
export const LAZY_MODAL_FALLBACK = createElement(LazySurfaceSkeleton, { variant: 'modal' })

export const NativeAttentionView = lazy(async () => {
  const m = await import('../components/native-presence/NativeAttentionView')
  return { default: m.NativeAttentionView }
})

export const AgentClisSettingsView = lazy(async () => {
  const m = await import('../components/settings/agent-clis/AgentClisSettingsView')
  return { default: m.AgentClisSettingsView }
})

export const AppearanceSettingsView = lazy(async () => {
  const m = await import('../components/settings/appearance/AppearanceSettingsView')
  return { default: m.AppearanceSettingsView }
})

export const ShortcutsSettingsView = lazy(async () => {
  const m = await import('../components/settings/shortcuts/ShortcutsSettingsView')
  return { default: m.ShortcutsSettingsView }
})

export const LocalTelemetrySettingsView = lazy(async () => {
  const m = await import('../components/settings/local-telemetry/LocalTelemetrySettingsView')
  return { default: m.LocalTelemetrySettingsView }
})

export const RemoteControlSettingsView = lazy(async () => {
  const m = await import('../components/settings/remote-control/RemoteControlSettingsView')
  return { default: m.RemoteControlSettingsView }
})

export const DefaultSessionOnboardingView = lazy(async () => {
  const m = await import('../components/settings/session/DefaultSessionSettingsView')
  return { default: m.DefaultSessionOnboardingView }
})

export const DefaultSessionSettingsView = lazy(async () => {
  const m = await import('../components/settings/session/DefaultSessionSettingsView')
  return { default: m.DefaultSessionSettingsView }
})

export const SkillsSettingsView = lazy(async () => {
  const m = await import('../components/settings/skills/SkillsSettingsView')
  return { default: m.SkillsSettingsView }
})

export const AboutUpdatesView = lazy(async () => {
  const m = await import('../components/settings/updates/AboutUpdatesView')
  return { default: m.AboutUpdatesView }
})

export const ArchiveConfirmation = lazy(async () => {
  const m = await import('../components/workspace/ArchiveConfirmation')
  return { default: m.ArchiveConfirmation }
})

export const DeleteSessionConfirmation = lazy(async () => {
  const m = await import('../components/workspace/DeleteSessionConfirmation')
  return { default: m.DeleteSessionConfirmation }
})

export const ProjectDefaultsView = lazy(async () => {
  const m = await import('../components/workspace/ProjectDefaultsView')
  return { default: m.ProjectDefaultsView }
})
