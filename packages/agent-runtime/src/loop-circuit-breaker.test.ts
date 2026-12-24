import { describe, expect, it } from 'vitest'

import {
  canonicalToolKey,
  DEFAULT_LOOP_CIRCUIT_BREAKER_POLICY,
  LOOP_BREAKER_ARG_FIELD_MAX_CHARS,
  LOOP_BREAKER_MAX_REPEAT_COUNT,
  LoopCircuitBreaker,
} from './loop-circuit-breaker.js'

describe('canonicalToolKey', () => {
  it('produces deterministic 64-char SHA-256 hex independent of object key order', () => {
    const a = canonicalToolKey('read_file', { b: 2, a: 'hello', nested: { y: true, x: 1 } })
    const b = canonicalToolKey('read_file', { nested: { x: 1, y: true }, a: 'hello', b: 2 })
    expect(a).toMatch(/^[a-f0-9]{64}$/u)
    expect(a).toBe(b)
  })

  it('distinguishes commands that share a long prefix within 4,096 chars while bounding >100 KiB payloads', () => {
    const prefix = 'x'.repeat(2_000)
    const cmdA = canonicalToolKey('bash', { command: `${prefix} --flag-a` })
    const cmdB = canonicalToolKey('bash', { command: `${prefix} --flag-b` })
    expect(cmdA).not.toBe(cmdB)

    const hugePrefix = 'a'.repeat(LOOP_BREAKER_ARG_FIELD_MAX_CHARS)
    const hugeA = canonicalToolKey('write_file', { content: `${hugePrefix}${'1'.repeat(120_000)}` })
    const hugeB = canonicalToolKey('write_file', { content: `${hugePrefix}${'2'.repeat(120_000)}` })
    expect(hugeA).toMatch(/^[a-f0-9]{64}$/u)
    // Beyond 4,096 chars per string field, payloads are bounded deterministically.
    expect(hugeA).toBe(hugeB)
  })
})

describe('LoopCircuitBreaker', () => {
  it('warns at 4 identical calls and escalates to warning (escalated: true) at 6 without auto-pausing by default, self-healing on distinct progress or run finish', () => {
    const breaker = new LoopCircuitBreaker()
    const baseMs = 1_700_000_000_000
    expect(breaker.getState(baseMs)).toEqual({
      status: 'healthy',
      autoPauseEnabled: false,
    })

    for (let i = 1; i <= 3; i += 1) {
      const d = breaker.onToolCall({
        runId: 'run-default',
        roleSlug: 'lead',
        toolName: 'bash',
        args: { cmd: 'pnpm test' },
        nowMs: baseMs + i * 1_000,
      })
      expect(d.state.status).toBe('healthy')
      expect(d.changed).toBe(false)
      expect(d.shouldAutoPause).toBe(false)
    }

    const warn = breaker.onToolCall({
      runId: 'run-default',
      roleSlug: 'lead',
      toolName: 'bash',
      args: { cmd: 'pnpm test' },
      nowMs: baseMs + 4_000,
    })
    expect(warn.changed).toBe(true)
    expect(warn.shouldAutoPause).toBe(false)
    expect(warn.state.status).toBe('warning')
    expect(warn.state.escalated).toBeUndefined()
    expect(warn.state.reason).toBe('repeat_tool')
    expect(warn.state.repeatCount).toBe(4)

    const fifth = breaker.onToolCall({
      runId: 'run-default',
      roleSlug: 'lead',
      toolName: 'bash',
      args: { cmd: 'pnpm test' },
      nowMs: baseMs + 5_000,
    })
    expect(fifth.state.status).toBe('warning')
    expect(fifth.state.escalated).toBeUndefined()
    expect(fifth.state.repeatCount).toBe(5)

    const escalated = breaker.onToolCall({
      runId: 'run-default',
      roleSlug: 'lead',
      toolName: 'bash',
      args: { cmd: 'pnpm test' },
      nowMs: baseMs + 6_000,
    })
    expect(escalated.changed).toBe(true)
    expect(escalated.state.status).toBe('warning')
    expect(escalated.state.escalated).toBe(true)
    expect(escalated.state.reason).toBe('repeat_tool')
    expect(escalated.state.repeatCount).toBe(6)
    expect(escalated.shouldAutoPause).toBe(false)
    expect(escalated.state.autoPauseTriggered).toBeUndefined()
    expect(breaker.getPauseEpoch()).toBe(0)

    // Unpaused escalated warning self-heals cleanly when the run finishes normally.
    const finished = breaker.onRunFinished('run-default', baseMs + 7_000)
    expect(finished.changed).toBe(true)
    expect(finished.state.status).toBe('healthy')
    expect(finished.state.escalated).toBeUndefined()
  })

  it('requests graceful auto-pause once when autoPauseEnabled is explicitly turned on and keeps pauseEpoch stable across toggles', () => {
    const breaker = new LoopCircuitBreaker({ autoPauseEnabled: true })
    const baseMs = 1_700_000_000_000

    for (let i = 1; i <= 5; i += 1) {
      const d = breaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'read_file',
        args: { path: 'src/a.ts' },
        nowMs: baseMs + i * 1_000,
      })
      expect(d.shouldAutoPause).toBe(false)
    }

    const sixth = breaker.onToolCall({
      roleSlug: 'lead',
      toolName: 'read_file',
      args: { path: 'src/a.ts' },
      nowMs: baseMs + 6_000,
    })
    expect(sixth.state.status).toBe('paused_for_user')
    expect(sixth.state.escalated).toBe(true)
    expect(sixth.shouldAutoPause).toBe(true)
    expect(sixth.state.autoPauseTriggered).toBe(true)
    expect(breaker.getPauseEpoch()).toBe(1)

    // Toggling auto-pause off/on while paused MUST NOT bump pauseEpoch or trigger immediate stop.
    const toggleOff = breaker.setAutoPauseEnabled(false, baseMs + 6_500)
    expect(toggleOff.shouldAutoPause).toBe(false)
    expect(breaker.getPauseEpoch()).toBe(1)
    const toggleOn = breaker.setAutoPauseEnabled(true, baseMs + 6_600)
    expect(toggleOn.shouldAutoPause).toBe(false)
    expect(breaker.getPauseEpoch()).toBe(1)

    // Subsequent call within quiet hold must NOT spam repeated auto-pause triggers.
    const seventh = breaker.onToolCall({
      roleSlug: 'lead',
      toolName: 'read_file',
      args: { path: 'src/a.ts' },
      nowMs: baseMs + 7_000,
    })
    expect(seventh.shouldAutoPause).toBe(false)
  })

  it('keeps 1-4 heterogeneous errors silent, warns at 5 / escalates at 8, catches same-command 3/5 and A-B ping-pong 5/6, and prevents repeat_tool flip-flop', () => {
    const breaker = new LoopCircuitBreaker()
    const baseMs = 1_700_000_000_000

    // 1-4 unsigned/heterogeneous consecutive errors stay completely silent (R01).
    for (let i = 1; i <= 4; i += 1) {
      const d = breaker.onToolError({
        runId: 'run-hetero',
        roleSlug: 'advisor',
        toolName: 'bash',
        nowMs: baseMs + i * 1_000,
      })
      expect(d.state.status).toBe('healthy')
    }
    const fifth = breaker.onToolError({
      runId: 'run-hetero',
      roleSlug: 'advisor',
      toolName: 'bash',
      nowMs: baseMs + 5_000,
    })
    expect(fifth.state.status).toBe('warning')
    expect(fifth.state.escalated).toBeUndefined()
    expect(fifth.state.sameCommandError).toBeUndefined()
    expect(fifth.state.reason).toBe('repeat_error')
    expect(fifth.state.repeatCount).toBe(5)

    // Tool success resets consecutive error streak and clears mild warning.
    const recovered = breaker.onToolSuccess(baseMs + 6_000, 'run-hetero')
    expect(recovered.changed).toBe(true)
    expect(recovered.state.status).toBe('healthy')

    // 8 consecutive heterogeneous errors escalate to warning (escalated: true) without fake paused_for_user.
    for (let i = 1; i <= 8; i += 1) {
      breaker.onToolError({
        runId: 'run-hetero',
        roleSlug: 'advisor',
        toolName: 'bash',
        nowMs: baseMs + 10_000 + i * 100,
      })
    }
    expect(breaker.getState(baseMs + 11_000)).toMatchObject({
      status: 'warning',
      escalated: true,
      reason: 'repeat_error',
      repeatCount: 8,
    })
    expect(breaker.getState(baseMs + 11_000).sameCommandError).toBeUndefined()
    // Recovery on tool success clears unpaused escalated warning too (R03).
    expect(breaker.onToolSuccess(baseMs + 12_000, 'run-hetero').state.status).toBe('healthy')

    // Same signed command failing 3x -> Tier 1 (sameCommandError: true), 4th start does NOT flip-flop to repeat_tool, 5th fail -> Tier 2A (R02).
    const sameSig = canonicalToolKey('bash', { cmd: 'pnpm test auth' })
    const sameResults = [1, 2, 3].map((i) => {
      breaker.onToolCall({
        runId: 'run-same',
        toolCallId: `s-${i}`,
        roleSlug: 'advisor',
        toolName: 'bash',
        argSignature: sameSig,
        nowMs: baseMs + 20_000 + i * 100,
      })
      return breaker.onToolError({
        runId: 'run-same',
        toolCallId: `s-${i}`,
        roleSlug: 'advisor',
        toolName: 'bash',
        nowMs: baseMs + 20_050 + i * 100,
      })
    })
    expect(sameResults[0]?.state.status).toBe('healthy')
    expect(sameResults[1]?.state.status).toBe('healthy')
    expect(sameResults[2]?.state).toMatchObject({
      status: 'warning',
      reason: 'repeat_error',
      sameCommandError: true,
      repeatCount: 3,
    })
    expect(sameResults[2]?.state.escalated).toBeUndefined()
    // 4th identical onToolCall must NOT overwrite active repeat_error with repeat_tool!
    const fourthStart = breaker.onToolCall({
      runId: 'run-same',
      toolCallId: 's-4',
      roleSlug: 'advisor',
      toolName: 'bash',
      argSignature: sameSig,
      nowMs: baseMs + 20_400,
    })
    expect(fourthStart.changed).toBe(false)
    expect(fourthStart.state.reason).toBe('repeat_error')
    breaker.onToolError({
      runId: 'run-same',
      toolCallId: 's-4',
      roleSlug: 'advisor',
      toolName: 'bash',
      nowMs: baseMs + 20_450,
    })
    breaker.onToolCall({
      runId: 'run-same',
      toolCallId: 's-5',
      roleSlug: 'advisor',
      toolName: 'bash',
      argSignature: sameSig,
      nowMs: baseMs + 20_500,
    })
    const fifthSameErr = breaker.onToolError({
      runId: 'run-same',
      toolCallId: 's-5',
      roleSlug: 'advisor',
      toolName: 'bash',
      nowMs: baseMs + 20_550,
    })
    expect(fifthSameErr.state).toMatchObject({
      status: 'warning',
      escalated: true,
      sameCommandError: true,
      reason: 'repeat_error',
      repeatCount: 5,
    })
    breaker.onRunFinished('run-same', baseMs + 21_000)

    // A <-> B ping-pong failing loop: A, B, A, B stay silent (4); 5th (A) -> Tier 1; 6th (B) -> Tier 2A!
    const sigA = canonicalToolKey('bash', { cmd: 'check-a' })
    const sigB = canonicalToolKey('bash', { cmd: 'check-b' })
    const seq = [sigA, sigB, sigA, sigB, sigA, sigB]
    const pingPongStates = seq.map((sig, idx) => {
      const n = idx + 1
      breaker.onToolCall({
        runId: 'run-pingpong',
        toolCallId: `pp-${n}`,
        roleSlug: 'advisor',
        toolName: 'bash',
        argSignature: sig,
        nowMs: baseMs + 30_000 + n * 100,
      })
      return breaker.onToolError({
        runId: 'run-pingpong',
        toolCallId: `pp-${n}`,
        roleSlug: 'advisor',
        toolName: 'bash',
        nowMs: baseMs + 30_050 + n * 100,
      }).state
    })
    expect(pingPongStates.slice(0, 4).map((s) => s.status)).toEqual([
      'healthy',
      'healthy',
      'healthy',
      'healthy',
    ])
    expect(pingPongStates[4]?.status).toBe('warning')
    expect(pingPongStates[4]?.escalated).toBeUndefined()
    expect(pingPongStates[5]).toMatchObject({
      status: 'warning',
      escalated: true,
      repeatCount: 6,
    })
    breaker.onRunFinished('run-pingpong', baseMs + 31_000)

    // A×3 (Tier 1) followed by distinct B×1 monotonically updates repeatCount 3 -> 4 without clearing.
    for (let i = 1; i <= 3; i += 1) {
      breaker.onToolCall({
        runId: 'run-mono',
        toolCallId: `m-${i}`,
        roleSlug: 'advisor',
        toolName: 'bash',
        argSignature: sigA,
        nowMs: baseMs + 40_000 + i * 100,
      })
      breaker.onToolError({
        runId: 'run-mono',
        toolCallId: `m-${i}`,
        roleSlug: 'advisor',
        toolName: 'bash',
        nowMs: baseMs + 40_050 + i * 100,
      })
    }
    expect(breaker.getState(baseMs + 40_400)).toMatchObject({
      status: 'warning',
      repeatCount: 3,
      sameCommandError: true,
    })
    breaker.onToolCall({
      runId: 'run-mono',
      toolCallId: 'm-4',
      roleSlug: 'advisor',
      toolName: 'bash',
      argSignature: sigB,
      nowMs: baseMs + 40_500,
    })
    const fourthMono = breaker.onToolError({
      runId: 'run-mono',
      toolCallId: 'm-4',
      roleSlug: 'advisor',
      toolName: 'bash',
      nowMs: baseMs + 40_550,
    })
    expect(fourthMono.state).toMatchObject({
      status: 'warning',
      reason: 'repeat_error',
      repeatCount: 4,
    })
    expect(fourthMono.state.sameCommandError).toBeUndefined()
  })

  it('escalates after 2 consecutive failures delegating to the same specialist role (warning+escalated when autoPause off, paused_for_user when on)', () => {
    const breaker = new LoopCircuitBreaker()
    const baseMs = 1_700_000_000_000

    const first = breaker.onDelegationFailure({ roleSlug: 'frontend', nowMs: baseMs + 1_000 })
    expect(first.state.status).toBe('healthy')

    const second = breaker.onDelegationFailure({ roleSlug: 'frontend', nowMs: baseMs + 2_000 })
    expect(second.changed).toBe(true)
    expect(second.state.status).toBe('warning')
    expect(second.state.escalated).toBe(true)
    expect(second.state.reason).toBe('repeat_delegation_failure')
    expect(second.state.roleSlug).toBe('frontend')
    expect(second.state.repeatCount).toBe(2)

    const autoBreaker = new LoopCircuitBreaker({ autoPauseEnabled: true })
    autoBreaker.onDelegationFailure({ roleSlug: 'frontend', nowMs: baseMs + 1_000 })
    const autoSecond = autoBreaker.onDelegationFailure({
      roleSlug: 'frontend',
      nowMs: baseMs + 2_000,
    })
    expect(autoSecond.state.status).toBe('paused_for_user')
    expect(autoSecond.shouldAutoPause).toBe(true)
    expect(autoBreaker.getPauseEpoch()).toBe(1)
  })

  it('resets delegation failure streak on delegation success or compaction end (fail -> success -> fail stays healthy)', () => {
    const breaker = new LoopCircuitBreaker({ autoPauseEnabled: true })
    const t0 = 1_700_000_000_000

    expect(
      breaker.onDelegationFailure({ roleSlug: 'frontend', nowMs: t0 + 1_000 }).state.status,
    ).toBe('healthy')
    expect(breaker.onDelegationSuccess({ nowMs: t0 + 2_000 }).state.status).toBe('healthy')
    const afterRecovery = breaker.onDelegationFailure({ roleSlug: 'frontend', nowMs: t0 + 3_000 })
    expect(afterRecovery.state.status).toBe('healthy')
    expect(afterRecovery.shouldAutoPause).toBe(false)

    // Compaction end also resets delegation failure streak.
    breaker.onCompactionEnd(t0 + 4_000)
    const postCompactMs =
      t0 + 4_000 + DEFAULT_LOOP_CIRCUIT_BREAKER_POLICY.postCompactGraceMs + 1_000
    const afterCompact = breaker.onDelegationFailure({ roleSlug: 'frontend', nowMs: postCompactMs })
    expect(afterCompact.state.status).toBe('healthy')
    expect(afterCompact.shouldAutoPause).toBe(false)
  })

  it('distinguishes paginated reads via real argSignature, skips events without args/argSignature, and saturates repeatCount at 10,000', () => {
    const breaker = new LoopCircuitBreaker({ autoPauseEnabled: true })
    const t0 = 1_700_000_000_000

    // Six paginated reads of the same file with distinct offsets must stay healthy.
    for (let page = 0; page < 6; page += 1) {
      const sig = canonicalToolKey('Read', {
        file_path: 'src/big.ts',
        offset: page * 200,
        limit: 200,
      })
      const d = breaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'Read',
        argSignature: sig,
        nowMs: t0 + page * 1_000,
      })
      expect(d.state.status).toBe('healthy')
      expect(d.shouldAutoPause).toBe(false)
    }

    // Events lacking both argSignature and args interrupt any ongoing repeat_tool streak.
    const interleaveBreaker = new LoopCircuitBreaker({ autoPauseEnabled: true })
    const sameSig = canonicalToolKey('Read', { file_path: 'src/a.ts', offset: 0 })
    for (let i = 0; i < 5; i += 1) {
      interleaveBreaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'Read',
        argSignature: sameSig,
        nowMs: t0 + i * 1_000,
      })
    }
    expect(interleaveBreaker.getState(t0 + 5_000).status).toBe('warning')
    // An intervening unsigned call breaks the consecutive repeat_tool streak cleanly.
    const unsignedDecision = interleaveBreaker.onToolCall({
      roleSlug: 'lead',
      toolName: 'unknown_tool',
      nowMs: t0 + 6_000,
    })
    expect(unsignedDecision.state.status).toBe('healthy')
    const afterInterleave = interleaveBreaker.onToolCall({
      roleSlug: 'lead',
      toolName: 'Read',
      argSignature: sameSig,
      nowMs: t0 + 7_000,
    })
    expect(afterInterleave.state.status).toBe('healthy')
    expect(afterInterleave.shouldAutoPause).toBe(false)

    // Wide objects with > 200 keys stay strictly bounded without allocating/sorting all keys.
    const wideArgs: Record<string, string> = {}
    for (let i = 0; i < 250; i += 1) {
      wideArgs[`k${String(i).padStart(3, '0')}`] = `v${i}`
    }
    expect(canonicalToolKey('wide', wideArgs)).toMatch(/^[a-f0-9]{64}$/u)

    // Repeat count saturates at LOOP_BREAKER_MAX_REPEAT_COUNT (10,000).
    const capBreaker = new LoopCircuitBreaker()
    const fixedSig = canonicalToolKey('bash', { command: 'echo hi' })
    for (let i = 0; i < LOOP_BREAKER_MAX_REPEAT_COUNT + 5; i += 1) {
      capBreaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'bash',
        argSignature: fixedSig,
        nowMs: t0 + i,
      })
    }
    expect(capBreaker.getState(t0 + 20_000).repeatCount).toBe(LOOP_BREAKER_MAX_REPEAT_COUNT)
  })

  it('exempts PreCompact (5 min) and PostCompact (90 s) windows from false positives', () => {
    const breaker = new LoopCircuitBreaker()
    const t0 = 1_700_000_000_000

    breaker.onCompactionStart(t0)
    expect(breaker.isCompactionExempt(t0 + 60_000)).toBe(true)
    for (let i = 0; i < 8; i += 1) {
      const d = breaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'read_file',
        args: { path: 'a.ts' },
        nowMs: t0 + 60_000 + i * 1_000,
      })
      expect(d.state.status).toBe('healthy')
    }

    const tEnd = t0 + 120_000
    breaker.onCompactionEnd(tEnd)
    expect(breaker.isCompactionExempt(tEnd + 45_000)).toBe(true)
    for (let i = 0; i < 8; i += 1) {
      const d = breaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'read_file',
        args: { path: 'a.ts' },
        nowMs: tEnd + 45_000 + i * 1_000,
      })
      expect(d.state.status).toBe('healthy')
    }

    // After 90s post-compact grace expires, normal detection resumes cleanly.
    const tAfter = tEnd + DEFAULT_LOOP_CIRCUIT_BREAKER_POLICY.postCompactGraceMs + 1_000
    expect(breaker.isCompactionExempt(tAfter)).toBe(false)
    for (let i = 0; i < 4; i += 1) {
      breaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'read_file',
        args: { path: 'a.ts' },
        nowMs: tAfter + i * 1_000,
      })
    }
    expect(breaker.getState(tAfter + 5_000).status).toBe('warning')
  })

  it('honors 300s quiet hold on continue, 10min cooldown on ignore, and full reset on user input', () => {
    const breaker = new LoopCircuitBreaker()
    const t0 = 1_700_000_000_000

    for (let i = 0; i < 4; i += 1) {
      breaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'bash',
        args: { c: 1 },
        nowMs: t0 + i * 100,
      })
    }
    expect(breaker.getState(t0 + 500).status).toBe('warning')

    // Ignore applies category-scoped 10-minute cooldown (silencing repeat_tool without blinding repeat_delegation_failure).
    const ignored = breaker.onUserAction('ignore', t0 + 1_000)
    expect(ignored.state.status).toBe('healthy')

    for (let i = 0; i < 8; i += 1) {
      const d = breaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'bash',
        args: { c: 1 },
        nowMs: t0 + 60_000 + i * 100,
      })
      expect(d.state.status).toBe('healthy')
    }
    // Unrelated delegation failures remain unblinded while repeat_tool is in cooldown (R07).
    breaker.onDelegationFailure({ roleSlug: 'advisor', nowMs: t0 + 65_000 })
    const unblindedDel = breaker.onDelegationFailure({ roleSlug: 'advisor', nowMs: t0 + 65_100 })
    expect(unblindedDel.state).toMatchObject({
      status: 'warning',
      escalated: true,
      reason: 'repeat_delegation_failure',
    })

    // New user prompt/steer immediately clears cooldowns & streaks.
    breaker.onUserPromptOrSteer(t0 + 70_000)
    for (let i = 0; i < 4; i += 1) {
      breaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'bash',
        args: { c: 1 },
        nowMs: t0 + 71_000 + i * 100,
      })
    }
    expect(breaker.getState(t0 + 72_000).status).toBe('warning')

    // Continue applies 300s quiet hold on repeat_tool.
    breaker.onUserAction('continue', t0 + 73_000)
    for (let i = 0; i < 6; i += 1) {
      const d = breaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'bash',
        args: { c: 1 },
        nowMs: t0 + 200_000 + i * 100,
      })
      expect(d.state.status).toBe('healthy')
    }

    // After 300s quiet hold expires, alerts fire again.
    const tAfterHold = t0 + 73_000 + DEFAULT_LOOP_CIRCUIT_BREAKER_POLICY.quietHoldMs + 1_000
    for (let i = 0; i < 4; i += 1) {
      breaker.onToolCall({
        roleSlug: 'lead',
        toolName: 'bash',
        args: { c: 2 },
        nowMs: tAfterHold + i * 100,
      })
    }
    expect(breaker.getState(tAfterHold + 500).status).toBe('warning')
  })

  it('isolates tool streaks per runId across concurrent fan-out siblings and clears on onRunFinished', () => {
    const breaker = new LoopCircuitBreaker()
    const t0 = 1_700_100_000_000

    // Interleaved identical tool calls on run-a and run-b stay isolated (3 each < warning threshold 4).
    for (let i = 0; i < 3; i += 1) {
      expect(
        breaker.onToolCall({
          runId: 'run-a',
          roleSlug: 'advisor',
          toolName: 'read_file',
          args: { path: 'src/a.ts' },
          nowMs: t0 + i * 200,
        }).state.status,
      ).toBe('healthy')
      expect(
        breaker.onToolCall({
          runId: 'run-b',
          roleSlug: 'security',
          toolName: 'read_file',
          args: { path: 'src/a.ts' },
          nowMs: t0 + i * 200 + 50,
        }).state.status,
      ).toBe('healthy')
    }

    // Interleaving a different tool on run-b MUST NOT reset run-a's streak.
    breaker.onToolCall({
      runId: 'run-b',
      roleSlug: 'security',
      toolName: 'grep_search',
      args: { query: 'auth' },
      nowMs: t0 + 800,
    })

    // 4th identical call on run-a triggers warning cleanly.
    const warned = breaker.onToolCall({
      runId: 'run-a',
      roleSlug: 'advisor',
      toolName: 'read_file',
      args: { path: 'src/a.ts' },
      nowMs: t0 + 900,
    })
    expect(warned.state.status).toBe('warning')
    expect(warned.state.reason).toBe('repeat_tool')

    // Tool success on run-b MUST NOT clear run-a's active warning; finishing run-a clears it.
    breaker.onToolSuccess(t0 + 950, 'run-b')
    expect(breaker.getState(t0 + 960).status).toBe('warning')
    const afterFinish = breaker.onRunFinished('run-a', t0 + 1_000)
    expect(afterFinish.state.status).toBe('healthy')

    // Higher-rank Tier 2A on run-a MUST NOT be downgraded or cleared by a Tier 1 warning or finish on run-b (R06).
    for (let i = 1; i <= 6; i += 1) {
      breaker.onToolCall({
        runId: 'run-a',
        roleSlug: 'advisor',
        toolName: 'read_file',
        args: { path: 'src/a.ts' },
        nowMs: t0 + 1_000 + i * 20,
      })
    }
    expect(breaker.getState(t0 + 1_200)).toMatchObject({
      status: 'warning',
      escalated: true,
      roleSlug: 'advisor',
    })
    for (let i = 1; i <= 4; i += 1) {
      const siblingMild = breaker.onToolCall({
        runId: 'run-b',
        roleSlug: 'security',
        toolName: 'read_file',
        args: { path: 'src/b.ts' },
        nowMs: t0 + 1_300 + i * 10,
      })
      expect(siblingMild.state).toMatchObject({
        status: 'warning',
        escalated: true,
        roleSlug: 'advisor',
      })
    }
    expect(breaker.onRunFinished('run-b', t0 + 1_400).state).toMatchObject({
      status: 'warning',
      escalated: true,
      roleSlug: 'advisor',
    })
    expect(breaker.onRunFinished('run-a', t0 + 1_500).state.status).toBe('healthy')

    // Session-level repeat_delegation_failure remains session-owned across runs (Astra R1 A5).
    for (let i = 0; i < 2; i += 1) {
      breaker.onDelegationFailure({ roleSlug: 'advisor', nowMs: t0 + 2_000 + i * 100 })
    }
    expect(breaker.getState(t0 + 2_500)).toMatchObject({
      status: 'warning',
      escalated: true,
      reason: 'repeat_delegation_failure',
    })
    // Sibling run compaction start/end, lower-severity warnings, and onRunFinished MUST NOT clear
    // or downgrade a session-owned `repeat_delegation_failure` alert (Astra R1 A5).
    expect(breaker.onCompactionStart(t0 + 2_520, 'run-b').state).toMatchObject({
      status: 'warning',
      escalated: true,
      reason: 'repeat_delegation_failure',
    })
    expect(breaker.onCompactionEnd(t0 + 2_540, 'run-b').state).toMatchObject({
      status: 'warning',
      escalated: true,
      reason: 'repeat_delegation_failure',
    })
    for (let i = 0; i < 6; i += 1) {
      const d = breaker.onToolCall({
        runId: 'run-c',
        roleSlug: 'perf',
        toolName: 'read_file',
        args: { path: 'src/c.ts' },
        nowMs: t0 + 2_550 + i * 10,
      })
      expect(d.state).toMatchObject({
        status: 'warning',
        escalated: true,
        reason: 'repeat_delegation_failure',
      })
    }
    expect(breaker.onRunFinished('run-b', t0 + 2_600).state.reason).toBe(
      'repeat_delegation_failure',
    )
    expect(breaker.onRunFinished('run-c', t0 + 2_610).state.reason).toBe(
      'repeat_delegation_failure',
    )
    // Explicit user action clears the session-owned alert cleanly.
    expect(breaker.onUserAction('continue', t0 + 2_700).state.status).toBe('healthy')

    // R2-4: Enabling auto-pause AFTER a session-owned `repeat_delegation_failure` alert must still
    // trigger one-shot `shouldAutoPause: true` when another Run escalates, preserving the session reason.
    const breaker2 = new LoopCircuitBreaker({ autoPauseEnabled: false })
    expect(breaker2.onDelegationFailure({ roleSlug: 'advisor', nowMs: t0 }).shouldAutoPause).toBe(
      false,
    )
    const sessAlert = breaker2.onDelegationFailure({ roleSlug: 'advisor', nowMs: t0 + 100 })
    expect(sessAlert.state).toMatchObject({
      status: 'warning',
      escalated: true,
      reason: 'repeat_delegation_failure',
    })
    expect(sessAlert.shouldAutoPause).toBe(false)

    breaker2.setAutoPauseEnabled(true, t0 + 200)
    let autoPauseTriggers = 0
    for (let i = 0; i < 8; i += 1) {
      const d = breaker2.onToolCall({
        runId: 'run-sibling',
        roleSlug: 'perf',
        toolName: 'read_file',
        args: { path: 'src/loop.ts' },
        nowMs: t0 + 300 + i * 10,
      })
      if (d.shouldAutoPause) autoPauseTriggers += 1
      expect(d.state.reason).toBe('repeat_delegation_failure')
      expect(d.state.roleSlug).toBe('advisor')
    }
    expect(autoPauseTriggers).toBe(1)
    expect(breaker2.getState(t0 + 400).status).toBe('paused_for_user')
    expect(breaker2.getPauseEpoch()).toBe(1)
  })

  it('deduplicates same-fanoutBatchId sibling failures and exempts transientStartupFailure', () => {
    const breaker = new LoopCircuitBreaker()
    const t0 = 1_700_000_000_000

    // Transient infrastructure startup failures never trip repeat_delegation_failure.
    for (let i = 0; i < 4; i += 1) {
      const d = breaker.onDelegationFailure({
        roleSlug: 'aide',
        nowMs: t0 + i * 100,
        fanoutBatchId: `batch-transient-${i}`,
        transientStartupFailure: true,
      })
      expect(d.state.status).toBe('healthy')
      expect(d.changed).toBe(false)
    }

    // Multiple sibling failures inside the same fan-out batch count as only 1 dispatch failure.
    const first = breaker.onDelegationFailure({
      roleSlug: 'aide',
      nowMs: t0 + 1_000,
      fanoutBatchId: 'batch-1',
    })
    expect(first.state.status).toBe('healthy')
    const secondSameBatch = breaker.onDelegationFailure({
      roleSlug: 'aide',
      nowMs: t0 + 1_050,
      fanoutBatchId: 'batch-1',
    })
    expect(secondSameBatch.state.status).toBe('healthy')
    expect(secondSameBatch.changed).toBe(false)

    // A failure in a subsequent distinct batch escalates cleanly.
    const secondDistinctBatch = breaker.onDelegationFailure({
      roleSlug: 'aide',
      nowMs: t0 + 2_000,
      fanoutBatchId: 'batch-2',
    })
    expect(secondDistinctBatch.state.status).toBe('warning')
    expect(secondDistinctBatch.state.escalated).toBe(true)
    expect(secondDistinctBatch.state.reason).toBe('repeat_delegation_failure')
    expect(secondDistinctBatch.state.repeatCount).toBe(2)
  })

  it('deduplicates same-wave parallel tool errors, isolates pre-reset/compaction-exempt calls, handles interrupts, and tracks lastAlert history', () => {
    const t0 = 1_700_200_000_000
    const breaker = new LoopCircuitBreaker()

    // (a) 5 concurrent tools launched in the same wave all failing advance error count at most once.
    for (let i = 1; i <= 5; i += 1) {
      breaker.onToolCall({
        runId: 'run-wave',
        toolCallId: `w1-t${i}`,
        roleSlug: 'aide',
        toolName: 'bash',
        args: { idx: i },
        nowMs: t0 + i * 10,
      })
    }
    for (let i = 1; i <= 5; i += 1) {
      const decision = breaker.onToolError({
        runId: 'run-wave',
        toolCallId: `w1-t${i}`,
        roleSlug: 'aide',
        toolName: 'bash',
        nowMs: t0 + 100 + i * 10,
      })
      expect(decision.state.status).toBe('healthy')
    }

    // Subsequent distinct failed waves reach warning at 5 and escalated warning at 8.
    const failWave = (wave: number, waveTs: number) => {
      breaker.onToolCall({
        runId: 'run-wave',
        toolCallId: `w${wave}-t1`,
        roleSlug: 'aide',
        toolName: 'bash',
        args: { wave },
        nowMs: waveTs,
      })
      return breaker.onToolError({
        runId: 'run-wave',
        toolCallId: `w${wave}-t1`,
        roleSlug: 'aide',
        toolName: 'bash',
        nowMs: waveTs + 50,
      })
    }

    expect(failWave(2, t0 + 1_000).state.status).toBe('healthy')
    expect(failWave(3, t0 + 2_000).state.status).toBe('healthy')
    expect(failWave(4, t0 + 3_000).state.status).toBe('healthy')
    const w5 = failWave(5, t0 + 4_000)
    expect(w5.state.status).toBe('warning')
    expect(w5.state.escalated).toBeUndefined()
    expect(w5.state.reason).toBe('repeat_error')
    expect(w5.state.roleSlug).toBe('aide')
    expect(w5.state.repeatCount).toBe(5)
    expect(breaker.getLastAlert()).toMatchObject({
      status: 'warning',
      reason: 'repeat_error',
      roleSlug: 'aide',
      toolName: 'bash',
      repeatCount: 5,
      updatedAt: new Date(t0 + 4_050).toISOString(),
    })

    expect(failWave(6, t0 + 5_000).state.escalated).toBeUndefined()
    expect(failWave(7, t0 + 6_000).state.escalated).toBeUndefined()
    const w8 = failWave(8, t0 + 7_000)
    expect(w8.state.status).toBe('warning')
    expect(w8.state.escalated).toBe(true)
    expect(w8.state.reason).toBe('repeat_error')
    expect(w8.state.repeatCount).toBe(8)

    // Steer clears active alert and stamps clearedAt on getLastAlert().
    const steered = breaker.onUserPromptOrSteer(t0 + 8_000)
    expect(steered.state.status).toBe('healthy')
    expect(breaker.getLastAlert()).toMatchObject({
      reason: 'repeat_error',
      roleSlug: 'aide',
      repeatCount: 8,
      clearedAt: new Date(t0 + 8_000).toISOString(),
    })

    // (b) Tools started BEFORE Steer, compaction end, or during postCompactGraceMs MUST NOT
    //     advance consecutiveErrorCount when failing after reset/grace ends.
    const isoBreaker = new LoopCircuitBreaker()
    for (let i = 1; i <= 5; i += 1) {
      isoBreaker.onToolCall({
        runId: 'run-iso',
        toolCallId: `pre-steer-${i}`,
        roleSlug: 'lead',
        toolName: 'bash',
        args: { i },
        nowMs: t0 + i * 10,
      })
    }
    isoBreaker.onUserPromptOrSteer(t0 + 1_000)
    for (let i = 1; i <= 5; i += 1) {
      expect(
        isoBreaker.onToolError({
          runId: 'run-iso',
          toolCallId: `pre-steer-${i}`,
          roleSlug: 'lead',
          toolName: 'bash',
          nowMs: t0 + 2_000 + i * 100,
        }).state.status,
      ).toBe('healthy')
    }

    for (let i = 1; i <= 5; i += 1) {
      isoBreaker.onToolCall({
        runId: 'run-iso',
        toolCallId: `pre-compact-${i}`,
        roleSlug: 'lead',
        toolName: 'bash',
        args: { pc: i },
        nowMs: t0 + 10_000 + i * 10,
      })
    }
    const compactEndTs = t0 + 11_000
    isoBreaker.onCompactionEnd(compactEndTs, 'run-iso')
    for (let i = 1; i <= 5; i += 1) {
      isoBreaker.onToolCall({
        runId: 'run-iso',
        toolCallId: `grace-${i}`,
        roleSlug: 'lead',
        toolName: 'bash',
        args: { g: i },
        nowMs: compactEndTs + i * 1_000,
      })
    }
    const afterGraceTs =
      compactEndTs + DEFAULT_LOOP_CIRCUIT_BREAKER_POLICY.postCompactGraceMs + 5_000
    for (let i = 1; i <= 5; i += 1) {
      expect(
        isoBreaker.onToolError({
          runId: 'run-iso',
          toolCallId: `pre-compact-${i}`,
          roleSlug: 'lead',
          toolName: 'bash',
          nowMs: afterGraceTs + i * 100,
        }).state.status,
      ).toBe('healthy')
      expect(
        isoBreaker.onToolError({
          runId: 'run-iso',
          toolCallId: `grace-${i}`,
          roleSlug: 'lead',
          toolName: 'bash',
          nowMs: afterGraceTs + 1_000 + i * 100,
        }).state.status,
      ).toBe('healthy')
    }
    // Verify consecutiveErrorCount is still 0 (4 distinct post-grace errors stay healthy, 5th warns).
    for (let i = 1; i <= 4; i += 1) {
      isoBreaker.onToolCall({
        runId: 'run-iso',
        toolCallId: `real-${i}`,
        roleSlug: 'lead',
        toolName: 'bash',
        args: { r: i },
        nowMs: afterGraceTs + 5_000 + i * 100,
      })
      expect(
        isoBreaker.onToolError({
          runId: 'run-iso',
          toolCallId: `real-${i}`,
          roleSlug: 'lead',
          toolName: 'bash',
          nowMs: afterGraceTs + 5_050 + i * 100,
        }).state.status,
      ).toBe('healthy')
    }

    // (c) onToolInterrupted frees tracking without counting as an error.
    isoBreaker.onToolCall({
      runId: 'run-iso',
      toolCallId: 'interrupted-1',
      roleSlug: 'lead',
      toolName: 'bash',
      args: { intr: 1 },
      nowMs: afterGraceTs + 10_000,
    })
    isoBreaker.onToolInterrupted('run-iso', 'interrupted-1')
    // Follow-up error carrying same ID cannot borrow an old/cleared wave and still increments once (5th warns).
    expect(isoBreaker.getState(afterGraceTs + 10_100).status).toBe('healthy')
    const fifthReal = isoBreaker.onToolError({
      runId: 'run-iso',
      toolCallId: 'interrupted-1',
      roleSlug: 'lead',
      toolName: 'bash',
      nowMs: afterGraceTs + 10_200,
    })
    expect(fifthReal.state.status).toBe('warning')
    expect(fifthReal.state.repeatCount).toBe(5)
  })

  it('keeps paused_for_user metadata and pauseEpoch immutable under late delegation or sibling escalations', () => {
    const t0 = 1_700_300_000_000
    const breaker = new LoopCircuitBreaker({ autoPauseEnabled: true })

    // Path A: 1 prior @advisor delegation failure, then 2nd @advisor run auto-pauses on repeat_tool (6x).
    breaker.onDelegationFailure({ roleSlug: 'advisor', nowMs: t0, fanoutBatchId: 'batch-1' })
    let pausedDecision = breaker.onToolCall({
      runId: 'run-spec',
      roleSlug: 'advisor',
      toolName: 'bash',
      argSignature: 'cmd:loop',
      nowMs: t0 + 1_000,
    })
    for (let i = 2; i <= 6; i += 1) {
      pausedDecision = breaker.onToolCall({
        runId: 'run-spec',
        roleSlug: 'advisor',
        toolName: 'bash',
        argSignature: 'cmd:loop',
        nowMs: t0 + i * 1_000,
      })
    }
    expect(pausedDecision.shouldAutoPause).toBe(true)
    expect(pausedDecision.state.status).toBe('paused_for_user')
    expect(pausedDecision.state.reason).toBe('repeat_tool')
    expect(pausedDecision.state.toolName).toBe('bash')
    expect(pausedDecision.state.repeatCount).toBe(6)
    expect(breaker.getPauseEpoch()).toBe(1)

    // Aborted specialist settles as failed -> triggers 2nd onDelegationFailure -> MUST NOT mutate paused state!
    const lateDelegation = breaker.onDelegationFailure({
      roleSlug: 'advisor',
      nowMs: t0 + 7_000,
      fanoutBatchId: 'batch-2',
    })
    expect(lateDelegation.changed).toBe(false)
    expect(lateDelegation.shouldAutoPause).toBe(false)
    expect(lateDelegation.state).toMatchObject({
      status: 'paused_for_user',
      reason: 'repeat_tool',
      roleSlug: 'advisor',
      toolName: 'bash',
      repeatCount: 6,
    })
    expect(breaker.getPauseEpoch()).toBe(1)

    // Path B: Late in-flight errors on same run or sibling run MUST NOT mutate paused metadata.
    for (let i = 1; i <= 5; i += 1) {
      const lateErr = breaker.onToolError({
        runId: 'run-sibling',
        roleSlug: 'security',
        toolName: 'shell',
        argSignature: 'cmd:sibling-fail',
        nowMs: t0 + 8_000 + i * 100,
      })
      expect(lateErr.changed).toBe(false)
      expect(lateErr.shouldAutoPause).toBe(false)
    }
    expect(breaker.getState(t0 + 9_000)).toMatchObject({
      status: 'paused_for_user',
      reason: 'repeat_tool',
      roleSlug: 'advisor',
      toolName: 'bash',
      repeatCount: 6,
    })
    expect(breaker.getPauseEpoch()).toBe(1)
  })

  it('scopes onUserAction streak clearing by category and treats post-self-heal actions as no-ops', () => {
    const t0 = 1_700_400_000_000
    const breaker = new LoopCircuitBreaker()

    // (1) 1 delegation failure + 3 identical tool calls (just below repeat_tool warning),
    //     then 3 identical command errors -> ignore mild repeat_error.
    breaker.onDelegationFailure({ roleSlug: 'advisor', nowMs: t0, fanoutBatchId: 'b1' })
    for (let i = 1; i <= 3; i += 1) {
      breaker.onToolCall({
        runId: 'run-tools',
        roleSlug: 'lead',
        toolName: 'read_file',
        argSignature: 'rf:1',
        nowMs: t0 + i * 100,
      })
    }
    for (let i = 1; i <= 3; i += 1) {
      breaker.onToolError({
        runId: 'run-err',
        roleSlug: 'advisor',
        toolName: 'bash',
        argSignature: 'cmd:err',
        nowMs: t0 + 1_000 + i * 100,
      })
    }
    expect(breaker.getState(t0 + 1_400)).toMatchObject({
      status: 'warning',
      reason: 'repeat_error',
    })

    // Ignore repeat_error: MUST clear repeat_error only, preserving repeat_tool AND delegation failure streaks!
    const ignoredErr = breaker.onUserAction('ignore', t0 + 1_500)
    expect(ignoredErr.state.status).toBe('healthy')

    // 4th identical tool call on run-tools STILL triggers mild repeat_tool warning!
    const toolWarn = breaker.onToolCall({
      runId: 'run-tools',
      roleSlug: 'lead',
      toolName: 'read_file',
      argSignature: 'rf:1',
      nowMs: t0 + 2_000,
    })
    expect(toolWarn.state).toMatchObject({
      status: 'warning',
      reason: 'repeat_tool',
      repeatCount: 4,
    })

    // 2nd delegation failure STILL escalates repeat_delegation_failure!
    const delEsc = breaker.onDelegationFailure({
      roleSlug: 'advisor',
      nowMs: t0 + 2_500,
      fanoutBatchId: 'b2',
    })
    expect(delEsc.state).toMatchObject({
      status: 'warning',
      escalated: true,
      reason: 'repeat_delegation_failure',
      repeatCount: 2,
    })

    // (2) Self-heal race: ignore arriving AFTER onToolSuccess self-healed to healthy MUST be a no-op
    //     (must NOT install a 10-min loopCooldownUntilMs or wipe live repeat_tool streak).
    const raceBreaker = new LoopCircuitBreaker()
    for (let i = 1; i <= 3; i += 1) {
      raceBreaker.onToolCall({
        runId: 'run-race-tool',
        roleSlug: 'lead',
        toolName: 'grep',
        argSignature: 'grep:x',
        nowMs: t0 + i * 10,
      })
      raceBreaker.onToolError({
        runId: 'run-race-err',
        roleSlug: 'advisor',
        toolName: 'bash',
        argSignature: 'cmd:x',
        nowMs: t0 + 100 + i * 10,
      })
    }
    expect(raceBreaker.getState(t0 + 200).status).toBe('warning')
    expect(raceBreaker.onToolSuccess(t0 + 300, 'run-race-err').state.status).toBe('healthy')

    // Stale ignore click lands on healthy state -> no-op.
    const staleIgnore = raceBreaker.onUserAction('ignore', t0 + 350)
    expect(staleIgnore.changed).toBe(false)
    expect(staleIgnore.state.status).toBe('healthy')

    // 4th repeat_tool call immediately warns (proving no bogus loopCooldownUntilMs was installed and streak survived).
    const fourthTool = raceBreaker.onToolCall({
      runId: 'run-race-tool',
      roleSlug: 'lead',
      toolName: 'grep',
      argSignature: 'grep:x',
      nowMs: t0 + 400,
    })
    expect(fourthTool.state).toMatchObject({
      status: 'warning',
      reason: 'repeat_tool',
      repeatCount: 4,
    })
  })

  it('downgrades cleanly across concurrent run alerts and session alerts instead of falsely clearing to healthy', () => {
    const t0 = 1_700_500_000_000
    const breaker = new LoopCircuitBreaker()

    // (1) Run A hits Tier 2A (rank 2), concurrent Run B hits Tier 1 (rank 1).
    for (let i = 1; i <= 6; i += 1) {
      breaker.onToolCall({
        runId: 'run-a',
        roleSlug: 'advisor',
        toolName: 'bash',
        argSignature: 'cmd:a',
        nowMs: t0 + i * 100,
      })
    }
    for (let i = 1; i <= 3; i += 1) {
      breaker.onToolError({
        runId: 'run-b',
        roleSlug: 'security',
        toolName: 'bash',
        argSignature: 'cmd:b',
        nowMs: t0 + 1_000 + i * 100,
      })
    }
    expect(breaker.getState(t0 + 1_500)).toMatchObject({
      status: 'warning',
      escalated: true,
      roleSlug: 'advisor',
      reason: 'repeat_tool',
    })

    // Finishing Run A MUST downgrade to Run B's active Tier 1 mild warning (NOT healthy!).
    const afterA = breaker.onRunFinished('run-a', t0 + 2_000)
    expect(afterA.changed).toBe(true)
    expect(afterA.state).toMatchObject({
      status: 'warning',
      roleSlug: 'security',
      reason: 'repeat_error',
      sameCommandError: true,
      repeatCount: 3,
    })
    expect(afterA.state.escalated).toBeUndefined()

    // (2) Run B escalates to Tier 2A repeat_error (rank 2), Run C hits Tier 2A repeat_tool (rank 2).
    for (let i = 4; i <= 5; i += 1) {
      breaker.onToolError({
        runId: 'run-b',
        roleSlug: 'security',
        toolName: 'bash',
        argSignature: 'cmd:b',
        nowMs: t0 + 3_000 + i * 100,
      })
    }
    for (let i = 1; i <= 6; i += 1) {
      breaker.onToolCall({
        runId: 'run-c',
        roleSlug: 'reviewer',
        toolName: 'read_file',
        argSignature: 'rf:c',
        nowMs: t0 + 4_000 + i * 100,
      })
    }
    // repeat_error beats repeat_tool at equal rank 2; finishing Run C keeps Run B's Tier 2A alert intact.
    expect(breaker.getState(t0 + 5_000)).toMatchObject({
      status: 'warning',
      escalated: true,
      roleSlug: 'security',
      reason: 'repeat_error',
    })
    const afterC = breaker.onRunFinished('run-c', t0 + 5_500)
    expect(afterC.state).toMatchObject({
      status: 'warning',
      escalated: true,
      roleSlug: 'security',
      reason: 'repeat_error',
    })

    // (3) Session-owned repeat_delegation_failure (rank 3) sits above Run B (rank 2);
    //     when delegation succeeds, breaker MUST downgrade back to Run B's Tier 2A alert!
    breaker.onDelegationFailure({ roleSlug: 'advisor', nowMs: t0 + 6_000, fanoutBatchId: 'd1' })
    const delAlert = breaker.onDelegationFailure({
      roleSlug: 'advisor',
      nowMs: t0 + 6_500,
      fanoutBatchId: 'd2',
    })
    expect(delAlert.state).toMatchObject({
      status: 'warning',
      escalated: true,
      roleSlug: 'advisor',
      reason: 'repeat_delegation_failure',
    })

    const afterDelSuccess = breaker.onDelegationSuccess({ nowMs: t0 + 7_000 })
    expect(afterDelSuccess.changed).toBe(true)
    expect(afterDelSuccess.state).toMatchObject({
      status: 'warning',
      escalated: true,
      roleSlug: 'security',
      reason: 'repeat_error',
    })

    // Finally, recovering Run B clears the last live alert to healthy.
    expect(breaker.onToolSuccess(t0 + 7_500, 'run-b').state.status).toBe('healthy')
  })
})
