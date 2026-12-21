import { describe, expect, it } from 'vitest'

import type { ResultDelivery } from '@pact/contracts'

import {
  freezeTriageInput,
  parseTriageDecision,
  triageDue,
  availableOperationSlots,
  decideAdmission,
  workspaceEffect,
  physicalState,
  protectsWorkspace,
  resolveInteractiveLeadState,
  resolveTargetExecution,
  isInteractiveLead,
  orderReadySessions,
  evaluateDelivery,
} from '../index.js'

describe('deterministic orchestration', () => {
  it('keeps one interactive Lead and protects four slots under automatic load', () => {
    const reader = {
      roleId: 'r',
      rolePersistence: 'ephemeral_cold',
      fanoutBatchId: 'b',
      turnWriteAccess: 'read_only',
    }
    const clarification = { ...reader, roleId: 'lead', delegationId: 't' }
    const batch = Array.from({ length: 6 }, () => reader)
    expect(decideAdmission(batch, clarification)).toBe('start')
    expect(decideAdmission(batch, { roleId: 'lead', rolePersistence: 'persistent' })).toBe('busy')
    expect(isInteractiveLead(clarification)).toBe(false)
    expect(availableOperationSlots('foreground', 8, 8)).toBe(4)
    expect(availableOperationSlots('background', 8, 8)).toBe(0)
  })
  it('shares one ordinary Lead only with delegated readers, never with direct or workflow actors', () => {
    const lead = { id: 'main', roleId: 'lead', rolePersistence: 'persistent' }
    const worker = {
      id: 'worker',
      roleId: 'r',
      rolePersistence: 'ephemeral_cold',
      turnWriteAccess: 'read_only',
      roleCapability: 'read_only',
      fanoutBatchId: 'batch',
      delegationId: 'task',
    }
    const readers = Array.from({ length: 6 }, (_, i) => ({
      ...worker,
      id: String(i),
      delegationId: String(i),
    }))
    expect(decideAdmission(readers, lead)).toBe('start')
    expect(decideAdmission([...readers, lead], worker)).toBe('busy')
    expect(decideAdmission([lead], worker)).toBe('start')
    expect(resolveInteractiveLeadState(readers)).toEqual({
      leadBusy: false,
      workersActive: true,
      onlyDelegatedReaders: true,
    })
    const active = [{ run: worker }, { run: lead }]
    expect(resolveTargetExecution(active)?.run).toBe(lead)
    expect(resolveTargetExecution(active, worker.id)?.run).toBe(worker)
    for (const changes of [
      { delegationId: null },
      { turnWriteAccess: 'write' },
      { collaboration: {} },
      { rolePersistence: 'persistent' },
    ]) {
      const other = { ...worker, ...changes }
      expect(decideAdmission([other], lead)).toBe('busy')
      expect(decideAdmission([lead], other)).toBe('busy')
    }
    expect(decideAdmission(readers, { ...lead, collaboration: {} })).toBe('busy')
    expect(decideAdmission(readers, { ...lead, runPurpose: 'delegation_synthesis' })).toBe('busy')
  })
  it('separates write effects from native settlement and permits only a coordinating Lead beside a writer', () => {
    const writer = {
      roleId: 'custom',
      roleCapability: 'write',
      turnWriteAccess: 'write',
      delegationId: 'd',
      rolePersistence: 'persistent',
    }
    const lead = { roleId: 'lead', rolePersistence: 'persistent', turnWriteAccess: 'read_only' }
    expect(decideAdmission([writer], lead)).toBe('start')
    expect(decideAdmission([writer], { ...lead, turnWriteAccess: 'write' })).toBe('busy')
    expect(decideAdmission([writer, lead], lead)).toBe('busy')
    for (const state of ['pending', 'unknown']) {
      expect(protectsWorkspace(workspaceEffect(writer), physicalState(state))).toBe(true)
      expect(protectsWorkspace('unknown', physicalState(state))).toBe(true)
      expect(protectsWorkspace('proven_read_only', physicalState(state))).toBe(false)
    }
    expect(protectsWorkspace('may_write', physicalState('settled'))).toBe(false)
  })

  it('rotates from the last session and never postpones the first deadline', () => {
    expect(orderReadySessions(['a', 'b', 'c'], 'b')).toEqual(['c', 'a', 'b'])
    expect(triageDue(100, [])).toBe(450)
  })
  it('keeps analysis separate from delivery, fences stale attempts and bindings', () => {
    const row: ResultDelivery = {
      sessionId: 's',
      taskId: 't',
      originRunId: 'a',
      intentRevision: 1,
      resultRevision: 2,
      triagedRevision: 2,
      leadDeliveryState: 'pending',
      deliveryRunId: null,
      deliveryIntentRevision: null,
    }
    const basis = {
      sessionId: 's',
      resultRevision: 2,
      intentRevision: 3,
      bindingCurrent: true,
      stopped: false,
    }
    expect(evaluateDelivery(row, basis)).toMatchObject({
      needsTriage: false,
      canClaim: true,
      intentChanged: true,
    })
    for (const override of [
      { sessionId: 'other' },
      { resultRevision: 1 },
      { bindingCurrent: false },
      { stopped: true },
    ]) {
      expect(evaluateDelivery(row, { ...basis, ...override }).canClaim).toBe(false)
    }
    for (const leadDeliveryState of ['unknown', 'claimed', 'accepted', 'superseded'] as const)
      expect(evaluateDelivery({ ...row, leadDeliveryState }, basis).canClaim).toBe(false)
  })
})

describe('incremental triage scheduling', () => {
  it('coalesces arrivals with three-second spacing and a two-analysis batch cap', () => {
    const times = [5350, 30350]
    expect(triageDue(5000, [])).toBe(times[0])
    expect(triageDue(30000, [5350])).toBe(times[1])
    expect(triageDue(90000, times)).toBeUndefined()
    expect(triageDue(5500, [5350])).toBe(8350)
    expect(triageDue(31000, times.slice(0, 2))).toBeUndefined()
    expect(
      isInteractiveLead({
        roleId: 'lead',
        rolePersistence: 'persistent',
        runPurpose: 'incremental_triage',
      }),
    ).toBe(false)
  })
  it('bounds multibyte and escaped data, rejects unknown actions, trailing output and oversized JSON', () => {
    const data = '🔍\n"'.repeat(5000)
    const members = Array.from({ length: 16 }, (_, i) => ({
      id: '00000000-1111-4333-aaaa-' + String(i).padStart(12, '0'),
      role: 'advisor',
      goal: data,
      doneCriteria: data,
      revision: 1,
      status: 'completed',
      summary: data,
      reason: data,
      verified: null,
      outcome: 'done',
    }))
    const input = freezeTriageInput({
      members,
      goal: data,
      sessionId: 's',
      batchId: 'b',
      originRunId: 'r',
      intentRevision: 1,
      observed: Object.fromEntries(members.slice(0, 15).map((m) => [m.id, 1])),
    })
    expect(new TextEncoder().encode(input).length).toBeLessThanOrEqual(16384)
    expect(JSON.parse(input).summaries).toHaveLength(15)
    const valid = JSON.stringify({ action: 'wait', summary: 'ok' })
    expect(parseTriageDecision(valid)?.action).toBe('wait')
    for (const raw of [
      valid + ' '.repeat(1024),
      valid + valid,
      valid.replace('wait', 'dispatch_followup'),
      JSON.stringify({ action: 'wait', summary: 'ok', targetIds: [] }),
    ])
      expect(parseTriageDecision(raw)).toBeUndefined()
  })
})
