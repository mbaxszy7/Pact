import type {
  RpcResult,
  TerminalStateEvent,
  TerminalSummary,
  TerminalVisibilityInput,
  TerminalVisibilityResult,
} from '@pact/contracts'

/**
 * Maintains the Main-process mirror of open Utility terminals for quit-blocking confirmation,
 * terminal lookup, and project-scoped renderer view release.
 */
export class TrackedTerminalMirror {
  private readonly terminals = new Map<string, TerminalSummary>()

  clear(): void {
    this.terminals.clear()
  }

  syncProjectList(projectId: string, listed: readonly TerminalSummary[]): void {
    const listedIds = new Set(listed.map((item) => item.id))
    for (const [existingId, existing] of this.terminals) {
      if (existing.projectId === projectId && !listedIds.has(existingId)) {
        this.terminals.delete(existingId)
      }
    }
    for (const terminal of listed) {
      this.terminals.set(terminal.id, terminal)
    }
  }

  recordClosed(terminalId: string): void {
    this.terminals.delete(terminalId)
  }

  applyStateEvent(stateEvent: TerminalStateEvent): void {
    if (stateEvent.kind === 'resync') return
    if (stateEvent.kind === 'removed') {
      this.terminals.delete(stateEvent.terminalId)
    } else {
      this.terminals.set(stateEvent.terminal.id, stateEvent.terminal)
    }
  }

  get(terminalId: string): TerminalSummary | undefined {
    return this.terminals.get(terminalId)
  }

  trackedOpenTerminalCount(): number {
    let count = 0
    for (const terminal of this.terminals.values()) {
      if (TrackedTerminalMirror.isBlockingTerminal(terminal)) count += 1
    }
    return count
  }

  async releaseProjectViews(
    projectId: string,
    setVisibility: (input: TerminalVisibilityInput) => Promise<RpcResult<TerminalVisibilityResult>>,
  ): Promise<RpcResult<{ released: true }>> {
    const projectTerminals = [...this.terminals.values()].filter(
      (terminal) => terminal.projectId === projectId,
    )
    await Promise.all(
      projectTerminals.map((terminal) =>
        setVisibility({
          terminalId: terminal.id,
          visible: false,
          rendererRetained: false,
          backpressurePaused: false,
        }).catch(() => undefined),
      ),
    )
    return { ok: true, value: { released: true } }
  }

  private static isBlockingTerminal(terminal: TerminalSummary): boolean {
    return (
      terminal.hasActiveChild ||
      terminal.state === 'starting' ||
      terminal.state === 'running' ||
      terminal.state === 'closing' ||
      terminal.state === 'unconfirmed'
    )
  }
}
