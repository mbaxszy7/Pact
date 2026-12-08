/**
 * Bounded active HTML iframe pool: caps resident inline sandboxed `<iframe>` elements
 * per viewport to `MAX_ACTIVE_HTML_IFRAMES` (4) using LRU eviction when scrolled offscreen.
 */

export const MAX_ACTIVE_HTML_IFRAMES = 4

interface PoolEntry {
  id: string
  visible: boolean
  lastUsed: number
  onEvict: () => void
}

let clock = 0
const activeSlots = new Map<string, PoolEntry>()

export function acquireHtmlIframeSlot(id: string, visible: boolean, onEvict: () => void): boolean {
  const existing = activeSlots.get(id)
  if (existing) {
    existing.visible = visible
    existing.lastUsed = ++clock
    existing.onEvict = onEvict
    return true
  }
  if (!visible) return false

  while (activeSlots.size >= MAX_ACTIVE_HTML_IFRAMES) {
    let victim: PoolEntry | undefined
    for (const entry of activeSlots.values()) {
      if (!victim) {
        victim = entry
        continue
      }
      // Prefer evicting non-visible entries before visible ones; break ties by LRU.
      if (entry.visible !== victim.visible) {
        if (!entry.visible) victim = entry
      } else if (entry.lastUsed < victim.lastUsed) {
        victim = entry
      }
    }
    if (!victim) break
    activeSlots.delete(victim.id)
    victim.onEvict()
  }

  activeSlots.set(id, { id, visible: true, lastUsed: ++clock, onEvict })
  return true
}

export function setHtmlIframeSlotVisibility(id: string, visible: boolean): void {
  const entry = activeSlots.get(id)
  if (!entry) return
  entry.visible = visible
  if (visible) entry.lastUsed = ++clock
}

export function releaseHtmlIframeSlot(id: string): void {
  activeSlots.delete(id)
}

export function activeHtmlIframeCount(): number {
  return activeSlots.size
}

export function resetHtmlIframePoolForTests(): void {
  activeSlots.clear()
  clock = 0
}
