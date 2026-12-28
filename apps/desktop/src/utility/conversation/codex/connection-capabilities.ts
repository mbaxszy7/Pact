import type { AgentRunInput } from '@pact/agent-runtime'

import { LEAD_ROLE_ID, RUNTIME_MINIMUM_VERSIONS } from '@pact/contracts'

// A process handshake identifies a compatibility profile, never the caller of a
// tool. A verified request still needs the live executor, thread and turn.
type Support = 'supported' | 'unsupported' | 'unknown'

export interface CodexConnectionCapabilities {
  readonly version: string | undefined
  readonly identityEvidence: 'verified_version' | 'unverified_version' | 'unrecognized_actor'
  readonly nativeTurnIdentity: Support
  readonly roleDelegation: Support
  readonly nativeSourceRead: Support
  readonly turnSpeedOverride: Support
  // Observations, never substitutes for per-operation dispatch and policy checks.
  steering: Support
}

const [minMajor, minMinor, minPatch] = RUNTIME_MINIMUM_VERSIONS.codex.split('.').map(Number)

export function codexConnectionCapabilities(userAgent: unknown): CodexConnectionCapabilities {
  const match =
    typeof userAgent === 'string'
      ? /^(?:pact|Codex [^/\r\n]{1,64}|codex_cli_rs)\/(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})(\+[0-9A-Za-z-]{1,64}(?:\.[0-9A-Za-z-]{1,64})*)?(?:\s|$)/u.exec(
          userAgent,
        )
      : null
  const version = match?.slice(1, 4).join('.')
  const meetsMinimum = Boolean(
    match &&
    (Number(match[1]) - minMajor! ||
      Number(match[2]) - minMinor! ||
      Number(match[3]) - minPatch!) >= 0,
  )
  // Build metadata preserves speed compatibility but cannot establish turn identity.
  const verified = Boolean(match && !match[4] && meetsMinimum)
  const nativeTurnIdentity = verified ? 'supported' : 'unknown'
  const turnSpeedOverride = !match ? 'unknown' : meetsMinimum ? 'supported' : 'unsupported'
  return {
    version,
    identityEvidence: verified
      ? 'verified_version'
      : version
        ? 'unverified_version'
        : 'unrecognized_actor',
    nativeTurnIdentity,
    roleDelegation: nativeTurnIdentity,
    nativeSourceRead: nativeTurnIdentity,
    turnSpeedOverride,
    steering: 'unknown',
  }
}

// The initialized CLI profile is only one prerequisite. Keep preflight, initial
// dispatch and steering aligned with the callbacks granted to this exact turn.
export function canDelegateOnCodexTurn(
  features: CodexConnectionCapabilities | undefined,
  input: AgentRunInput,
): boolean {
  return (
    features?.nativeTurnIdentity === 'supported' &&
    features.roleDelegation === 'supported' &&
    (input.roleId ?? LEAD_ROLE_ID) === LEAD_ROLE_ID &&
    !input.isSideChat &&
    !input.delegationId &&
    (input.subagentDepth ?? 0) === 0 &&
    typeof input.host?.workflow?.validateDelegation === 'function' &&
    typeof input.host.workflow.enqueueDelegation === 'function'
  )
}
