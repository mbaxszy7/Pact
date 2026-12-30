// A glob can introduce a fresh path inside an alternative or after negation.
export function hasUnsafeGlobTraversal(pattern: string): boolean {
  if (pattern.length > 4096 || !pattern.trim()) return true
  for (let i = 0; i < pattern.length; i++) {
    const code = pattern.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return (
    /(?:^|[{,|!(\s])(?:[\\/~]|[a-zA-Z]:)/u.test(pattern) ||
    /(?:^|[\\/!{,(|\s])\.\.(?:[\\/},)|\s]|$)/u.test(pattern)
  )
}
