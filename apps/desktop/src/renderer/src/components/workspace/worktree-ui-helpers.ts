export function formatWorktreeEnvSkipNotice(
  skippedEnvSymlinks?: readonly string[],
): string | undefined {
  if (!skippedEnvSymlinks || skippedEnvSymlinks.length === 0) return undefined
  const label = skippedEnvSymlinks.length === 1 ? 'symlink' : 'symlinks'
  return `Skipped ${label} ${skippedEnvSymlinks.join(', ')} (not copied into worktree)`
}
