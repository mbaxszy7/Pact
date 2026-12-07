import type { I18nRuntime } from '@pact/i18n'

export function formatWorktreeEnvSkipNotice(
  skippedEnvSymlinks?: readonly string[],
  t?: I18nRuntime['t'],
): string | undefined {
  if (!skippedEnvSymlinks || skippedEnvSymlinks.length === 0) return undefined
  const items = skippedEnvSymlinks.join(', ')
  if (t) {
    return t('app.notice.worktree_env_skipped', { count: skippedEnvSymlinks.length, items })
  }
  const label = skippedEnvSymlinks.length === 1 ? 'symlink' : 'symlinks'
  return `Skipped ${label} ${items} (not copied into worktree)`
}
