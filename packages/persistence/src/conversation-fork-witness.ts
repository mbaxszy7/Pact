import type {
  AgentNativeForkBoundary,
  AgentNativeForkWitness,
  RuntimeAgentId,
} from '@pact/contracts'

export function assertForkBoundaryMatchesAgent(
  agentId: RuntimeAgentId,
  boundary: AgentNativeForkBoundary,
): void {
  if (agentId === 'agy') {
    if (
      boundary.provider !== 'agy' ||
      !boundary.agyCut ||
      boundary.agyCut.executionId !== boundary.nativeCutId
    ) {
      throw new Error(
        'Antigravity Fork boundaries require provider "agy" and matching agyCut execution metadata.',
      )
    }
    return
  }
  if (
    (boundary.provider !== undefined && boundary.provider !== agentId) ||
    boundary.agyCut !== undefined
  ) {
    throw new Error(`The native Fork boundary provider does not match ${agentId}.`)
  }
}

export function assertForkWitnessMatchesAgent(
  agentId: RuntimeAgentId,
  source: AgentNativeForkBoundary,
  witness: AgentNativeForkWitness,
  expectedCandidateId: string | null,
  requireInitialized = false,
): void {
  assertForkBoundaryMatchesAgent(agentId, source)
  if (agentId !== 'claude' && witness.queuedCommandSourceMap !== undefined)
    throw new Error('Only Claude Fork witnesses can carry queued command identities.')
  if (
    witness.nativeSessionId !== expectedCandidateId ||
    witness.sourceNativeSessionId !== source.nativeSessionId ||
    witness.sourceCutId !== source.nativeCutId ||
    witness.sourcePrefixHash !== source.prefixHash ||
    witness.candidatePrefixHash !== source.prefixHash
  ) {
    throw new Error('The native witness does not belong to this source cutoff.')
  }
  if (requireInitialized && !witness.initializedAt) {
    throw new Error(
      'Native fork identity, cutoff, initialization or settlement has not been confirmed.',
    )
  }
  if (agentId === 'agy') {
    if (
      witness.provider !== 'agy' ||
      !witness.agyCut ||
      !source.agyCut ||
      witness.agyCut.executionId !== source.nativeCutId ||
      witness.agyCut.cutStepIdx !== source.agyCut.cutStepIdx ||
      witness.cutStepIdx !== witness.agyCut.cutStepIdx ||
      witness.sourceTrajectoryId !== source.agyCut.trajectoryId ||
      !witness.candidateTrajectoryId ||
      (requireInitialized &&
        (!witness.initializedPrefixHash ||
          (witness.initializedPrefixRecords !== undefined &&
            witness.candidatePrefixRecords !== undefined &&
            witness.initializedPrefixRecords !== witness.candidatePrefixRecords)))
    ) {
      throw new Error(
        'The Antigravity Fork witness does not match its provider, trajectory, prefix hash, or initialization metadata.',
      )
    }
    return
  }
  if (
    (witness.provider !== undefined && witness.provider !== agentId) ||
    witness.agyCut !== undefined
  ) {
    throw new Error(`The native Fork witness provider does not match ${agentId}.`)
  }
}
