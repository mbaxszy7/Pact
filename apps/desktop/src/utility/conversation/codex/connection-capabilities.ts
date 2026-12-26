import type { AgentRunInput } from '@pact/agent-runtime'

import { LEAD_ROLE_ID } from '@pact/contracts'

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

const verifiedTurnIdentityVersions = new Set(['0.163.0', '0.167.0', '0.171.0', '0.177.3'])

export function codexConnectionCapabilities(userAgent: unknown): CodexConnectionCapabilities {
  const match =
    typeof userAgent === 'string'
      ? /^(?:pact|Codex [^/\r\n]{1,64}|codex_cli_rs)\/(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})\.(0|[1-9]\d{0,4})(\+[0-9A-Za-z-]{1,64}(?:\.[0-9A-Za-z-]{1,64})*)?(?:\s|$)/u.exec(
          userAgent,
        )
      : null
  const version = match?.slice(1, 4).join('.')
  const verified = version !== undefined && !match?.[4] && verifiedTurnIdentityVersions.has(version)
  const nativeTurnIdentity = verified ? 'supported' : 'unknown'
  // Only serviceTierForTurn has evidence for a minimum version. Never infer
  // request identity, steering or instruction retention from that threshold.
  const turnSpeedOverride = !match
    ? 'unknown'
    : Number(match[1]) > 0 ||
        Number(match[2]) > 159 ||
        (Number(match[2]) === 159 && Number(match[3]) >= 2)
      ? 'supported'
      : 'unsupported'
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
