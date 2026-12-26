import { describe, expect, it } from 'vitest'

import { defaultBuiltInAdvisorRole, sessionCreateInputSchema } from './index.js'

const projectId = '00000000-0000-4000-8000-000000000001'
const sessionId = '00000000-0000-4000-8000-000000000002'
const groupId = '00000000-0000-4000-8000-000000000003'

const validSettings = {
  lead: {
    agentId: 'claude' as const,
    model: 'claude-sonnet-4-5',
    effort: 'medium' as const,
    speed: 'native' as const,
    capability: 'write' as const,
  },
  roles: [defaultBuiltInAdvisorRole('codex', { model: 'gpt-6.2-astra', effort: 'high' })],
  permissionMode: 'ask' as const,
}

describe('sessionCreateInputSchema (R11)', () => {
  it('accepts valid quick-create and explicit-create inputs with optional group revision', () => {
    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        useProjectDefaults: true,
      }).success,
    ).toBe(true)

    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        groupId,
        expectedGroupRevision: 3,
        useProjectDefaults: true,
        targetHostKey: 'remote:0123456789abcdef0123456789abcdef',
      }).success,
    ).toBe(true)

    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        settings: validSettings,
        worktree: { mode: 'main' },
      }).success,
    ).toBe(true)

    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        settings: { ...validSettings, permissionMode: 'full' },
        saveAsProjectDefaults: true,
        confirmedFullAccess: true,
      }).success,
    ).toBe(true)
  })

  it('rejects providing both branches, neither branch, or useProjectDefaults: false', () => {
    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        useProjectDefaults: true,
        settings: validSettings,
      }).success,
    ).toBe(false)

    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
      }).success,
    ).toBe(false)

    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        useProjectDefaults: false,
      }).success,
    ).toBe(false)
  })

  it('strictly rejects worktree, saveAsProjectDefaults, confirmedFullAccess, or extra keys on quick-create', () => {
    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        useProjectDefaults: true,
        worktree: { mode: 'main' },
      }).success,
    ).toBe(false)

    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        useProjectDefaults: true,
        saveAsProjectDefaults: true,
      }).success,
    ).toBe(false)

    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        useProjectDefaults: true,
        confirmedFullAccess: true,
      }).success,
    ).toBe(false)

    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        useProjectDefaults: true,
        unexpectedField: 'nope',
      }).success,
    ).toBe(false)
  })

  it('enforces paired groupId/expectedGroupRevision and explicit full-access confirmation', () => {
    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        useProjectDefaults: true,
        groupId,
      }).success,
    ).toBe(false)

    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        useProjectDefaults: true,
        expectedGroupRevision: 1,
      }).success,
    ).toBe(false)

    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        settings: validSettings,
        groupId,
      }).success,
    ).toBe(false)

    expect(
      sessionCreateInputSchema.safeParse({
        projectId,
        sessionId,
        settings: { ...validSettings, permissionMode: 'full' },
        saveAsProjectDefaults: true,
      }).success,
    ).toBe(false)
  })
})
