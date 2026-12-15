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
  it('warns at 4 identical calls and escalates to paused_for_user at 6 without auto-pausing by default', () => {
    const breaker = new LoopCircuitBreaker()
    const baseMs = 1_700_000_000_000
    expect(breaker.getState(baseMs)).toEqual({
      status: 'healthy',
      autoPauseEnabled: false,
    })

    for (let i = 1; i <= 3; i += 1) {
      const d = breaker.onToolCall({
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
      roleSlug: 'lead',
      toolName: 'bash',
      args: { cmd: 'pnpm test' },
      nowMs: baseMs + 4_000,
    })
    expect(warn.changed).toBe(true)
    expect(warn.shouldAutoPause).toBe(false)
    expect(warn.state.status).toBe('warning')
    expect(warn.state.reason).toBe('repeat_tool')
    expect(warn.state.repeatCount).toBe(4)

    const fifth = breaker.onToolCall({
      roleSlug: 'lead',
      toolName: 'bash',
      args: { cmd: 'pnpm test' },
      nowMs: baseMs + 5_000,
    })
    expect(fifth.state.status).toBe('warning')
    expect(fifth.state.repeatCount).toBe(5)

    const escalated = breaker.onToolCall({
      roleSlug: 'lead',
      toolName: 'bash',
      args: { cmd: 'pnpm test' },
      nowMs: baseMs + 6_000,
    })
    expect(escalated.changed).toBe(true)
    expect(escalated.state.status).toBe('paused_for_user')
    expect(escalated.state.reason).toBe('repeat_tool')
    expect(escalated.state.repeatCount).toBe(6)
    expect(escalated.shouldAutoPause).toBe(false)
    expect(escalated.state.autoPauseTriggered).toBeUndefined()
  })

  it('requests graceful auto-pause once when autoPauseEnabled is explicitly turned on', () => {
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
    expect(sixth.shouldAutoPause).toBe(true)
    expect(sixth.state.autoPauseTriggered).toBe(true)

    // Subsequent call within quiet hold must NOT spam repeated auto-pause triggers.
    const seventh = breaker.onToolCall({
      roleSlug: 'lead',
      toolName: 'read_file',
      args: { path: 'src/a.ts' },
      nowMs: baseMs + 7_000,
    })
    expect(seventh.shouldAutoPause).toBe(false)
  })

  it('warns on 3 consecutive tool errors, escalates at 5, and clears warning on tool success', () => {
    const breaker = new LoopCircuitBreaker()
    const baseMs = 1_700_000_000_000

    breaker.onToolError({ roleSlug: 'lead', toolName: 'bash', nowMs: baseMs + 1_000 })
    breaker.onToolError({ roleSlug: 'lead', toolName: 'bash', nowMs: baseMs + 2_000 })
    const warn = breaker.onToolError({ roleSlug: 'lead', toolName: 'bash', nowMs: baseMs + 3_000 })
    expect(warn.state.status).toBe('warning')
    expect(warn.state.reason).toBe('repeat_error')
    expect(warn.state.repeatCount).toBe(3)

    // Tool success resets consecutive error streak and clears warning.
    const recovered = breaker.onToolSuccess(baseMs + 4_000)
    expect(recovered.changed).toBe(true)
    expect(recovered.state.status).toBe('healthy')

    for (let i = 1; i <= 5; i += 1) {
      breaker.onToolError({ roleSlug: 'lead', toolName: 'bash', nowMs: baseMs + 10_000 + i * 100 })
    }
    expect(breaker.getState(baseMs + 11_000).status).toBe('paused_for_user')
    expect(breaker.getState(baseMs + 11_000).reason).toBe('repeat_error')
  })

  it('escalates after 2 consecutive failures delegating to the same specialist role', () => {
    const breaker = new LoopCircuitBreaker()
    const baseMs = 1_700_000_000_000

    const first = breaker.onDelegationFailure({ roleSlug: 'frontend', nowMs: baseMs + 1_000 })
    expect(first.state.status).toBe('healthy')

    const second = breaker.onDelegationFailure({ roleSlug: 'frontend', nowMs: baseMs + 2_000 })
    expect(second.changed).toBe(true)
    expect(second.state.status).toBe('paused_for_user')
    expect(second.state.reason).toBe('repeat_delegation_failure')
    expect(second.state.roleSlug).toBe('frontend')
    expect(second.state.repeatCount).toBe(2)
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

    // Ignore applies 10-minute cooldown.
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

    // Session-level repeat_delegation_failure remains session-owned across runs.
    for (let i = 0; i < 2; i += 1) {
      breaker.onDelegationFailure({ roleSlug: 'advisor', nowMs: t0 + 2_000 + i * 100 })
    }
    expect(breaker.getState(t0 + 2_500).status).toBe('paused_for_user')
    expect(breaker.getState(t0 + 2_500).reason).toBe('repeat_delegation_failure')
    // Sibling run compaction start/end, lower-severity warnings, and onRunFinished MUST NOT clear
    // or downgrade a session-owned `paused_for_user` alert (Astra R1 A5).
    expect(breaker.onCompactionStart(t0 + 2_520, 'run-b').state.status).toBe('paused_for_user')
    expect(breaker.onCompactionEnd(t0 + 2_540, 'run-b').state.status).toBe('paused_for_user')
    for (let i = 0; i < 4; i += 1) {
      const d = breaker.onToolCall({
        runId: 'run-c',
        roleSlug: 'perf',
        toolName: 'read_file',
        args: { path: 'src/c.ts' },
        nowMs: t0 + 2_550 + i * 10,
      })
      expect(d.state.status).toBe('paused_for_user')
      expect(d.state.reason).toBe('repeat_delegation_failure')
    }
    expect(breaker.onRunFinished('run-b', t0 + 2_600).state.status).toBe('paused_for_user')
    expect(breaker.onRunFinished('run-c', t0 + 2_610).state.status).toBe('paused_for_user')
    // Explicit user action clears the session-owned pause cleanly.
    expect(breaker.onUserAction('continue', t0 + 2_700).state.status).toBe('healthy')

    // R2-4: Enabling auto-pause AFTER a session-owned `repeat_delegation_failure` alert must still
    // trigger one-shot `shouldAutoPause: true` when another Run escalates, preserving the session reason.
    const breaker2 = new LoopCircuitBreaker({ autoPauseEnabled: false })
    expect(breaker2.onDelegationFailure({ roleSlug: 'advisor', nowMs: t0 }).shouldAutoPause).toBe(
      false,
    )
    const sessPause = breaker2.onDelegationFailure({ roleSlug: 'advisor', nowMs: t0 + 100 })
    expect(sessPause.state.status).toBe('paused_for_user')
    expect(sessPause.state.reason).toBe('repeat_delegation_failure')
    expect(sessPause.shouldAutoPause).toBe(false)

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
    expect(secondDistinctBatch.state.status).toBe('paused_for_user')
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

    // Subsequent distinct failed waves reach warning at 3 and paused_for_user at 5.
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
    const w3 = failWave(3, t0 + 2_000)
    expect(w3.state.status).toBe('warning')
    expect(w3.state.reason).toBe('repeat_error')
    expect(w3.state.roleSlug).toBe('aide')
    expect(w3.state.repeatCount).toBe(3)
    expect(breaker.getLastAlert()).toMatchObject({
      status: 'warning',
      reason: 'repeat_error',
      roleSlug: 'aide',
      toolName: 'bash',
      repeatCount: 3,
      updatedAt: new Date(t0 + 2_050).toISOString(),
    })

    expect(failWave(4, t0 + 3_000).state.status).toBe('warning')
    const w5 = failWave(5, t0 + 4_000)
    expect(w5.state.status).toBe('paused_for_user')
    expect(w5.state.reason).toBe('repeat_error')
    expect(w5.state.repeatCount).toBe(5)

    // Steer clears active alert and stamps clearedAt on getLastAlert().
    const steered = breaker.onUserPromptOrSteer(t0 + 5_000)
    expect(steered.state.status).toBe('healthy')
    expect(breaker.getLastAlert()).toMatchObject({
      reason: 'repeat_error',
      roleSlug: 'aide',
      repeatCount: 5,
      clearedAt: new Date(t0 + 5_000).toISOString(),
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
    // Verify consecutiveErrorCount is still 0 (first real post-grace error + 1 more stay healthy, 3rd warns).
    for (let i = 1; i <= 2; i += 1) {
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
    // Follow-up error carrying same ID cannot borrow an old/cleared wave and still increments once (3rd warns).
    expect(isoBreaker.getState(afterGraceTs + 10_100).status).toBe('healthy')
    const thirdReal = isoBreaker.onToolError({
      runId: 'run-iso',
      toolCallId: 'interrupted-1',
      roleSlug: 'lead',
      toolName: 'bash',
      nowMs: afterGraceTs + 10_200,
    })
    expect(thirdReal.state.status).toBe('warning')
    expect(thirdReal.state.repeatCount).toBe(3)
  })
})
