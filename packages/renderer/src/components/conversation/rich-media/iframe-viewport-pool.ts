/**
 * Bounded active HTML iframe pool: caps resident inline sandboxed `<iframe>` elements
 * per viewport to `MAX_ACTIVE_HTML_IFRAMES` (4) using LRU eviction when scrolled offscreen,
 * and promotes still-visible waiting previews when an active slot frees up.
 */

export const MAX_ACTIVE_HTML_IFRAMES = 4

interface PoolEntry {
  id: string
  visible: boolean
  lastUsed: number
  onEvict: () => void
  onGrant?: (() => void) | undefined
}

interface WaitingEntry {
  onEvict: () => void
  onGrant: () => void
}

let clock = 0
const activeSlots = new Map<string, PoolEntry>()
const waitingVisible = new Map<string, WaitingEntry>()

function promoteWaitingVisible(): void {
  while (activeSlots.size < MAX_ACTIVE_HTML_IFRAMES && waitingVisible.size > 0) {
    const next = waitingVisible.entries().next().value
    if (!next) break
    const [waitId, waiter] = next
    waitingVisible.delete(waitId)
    activeSlots.set(waitId, {
      id: waitId,
      visible: true,
      lastUsed: ++clock,
      onEvict: waiter.onEvict,
      onGrant: waiter.onGrant,
    })
    waiter.onGrant()
  }
}

export function acquireHtmlIframeSlot(
  id: string,
  visible: boolean,
  onEvict: () => void,
  onGrant?: () => void,
): boolean {
  waitingVisible.delete(id)
  const existing = activeSlots.get(id)
  if (existing) {
    existing.visible = visible
    existing.lastUsed = ++clock
    existing.onEvict = onEvict
    existing.onGrant = onGrant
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
    if (victim.visible && victim.onGrant) {
      waitingVisible.set(victim.id, { onEvict: victim.onEvict, onGrant: victim.onGrant })
    }
    victim.onEvict()
  }

  activeSlots.set(id, { id, visible: true, lastUsed: ++clock, onEvict, onGrant })
  return true
}

export function setHtmlIframeSlotVisibility(id: string, visible: boolean): void {
  if (!visible) waitingVisible.delete(id)
  const entry = activeSlots.get(id)
  if (!entry) return
  entry.visible = visible
  if (visible) {
    entry.lastUsed = ++clock
    return
  }
  if (waitingVisible.size > 0) {
    activeSlots.delete(id)
    entry.onEvict()
    promoteWaitingVisible()
  }
}

export function releaseHtmlIframeSlot(id: string): void {
  waitingVisible.delete(id)
  if (activeSlots.delete(id)) {
    promoteWaitingVisible()
  }
}

export function activeHtmlIframeCount(): number {
  return activeSlots.size
}

export function resetHtmlIframePoolForTests(): void {
  activeSlots.clear()
  waitingVisible.clear()
  clock = 0
}
