import type { ResultDelivery } from '@pact/contracts'

export function evaluateDelivery(
  result: ResultDelivery,
  basis: {
    sessionId: string
    resultRevision: number
    intentRevision: number
    bindingCurrent: boolean
    stopped: boolean
  },
) {
  const valid =
    result.sessionId === basis.sessionId &&
    result.resultRevision === basis.resultRevision &&
    result.resultRevision > 0 &&
    basis.bindingCurrent &&
    !basis.stopped
  const pending = valid && result.leadDeliveryState === 'pending' && result.deliveryRunId === null
  return {
    canClaim: pending,
    needsTriage: pending && result.triagedRevision < result.resultRevision,
    intentChanged: result.intentRevision !== basis.intentRevision,
    needsRecovery: valid && result.leadDeliveryState === 'unknown',
  }
}

export function deliveryGuidance(intentChanged: boolean): string {
  return intentChanged
    ? 'These results were requested earlier. Reconcile them with all intervening user messages and your replies. Follow the latest instructions, respect any changed or cancelled scope, and avoid repeating completed work.'
    : ''
}

export function observedRevisions(
  results: readonly ResultDelivery[],
  intentRevision: number,
  sessionId: string,
  scope: 'new' | 'cumulative' = 'new',
) {
  return Object.fromEntries(
    results
      .filter((result) => {
        const verdict = evaluateDelivery(result, {
          sessionId,
          intentRevision,
          resultRevision: result.resultRevision,
          bindingCurrent: true,
          stopped: false,
        })
        return (scope === 'new' ? verdict.needsTriage : verdict.canClaim) && !verdict.intentChanged
      })
      .toSorted((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0))
      .map((r) => [r.taskId, r.resultRevision]),
  )
}
