import { describe, expect, it } from 'vitest'

import {
  attachCodeIntelligenceInputSchema,
  codeIntelligenceSettingsSchema,
  codeRangeSchema,
  configureCodeIntelligenceServerInputSchema,
  customCodeServerSchema,
  queryCodeLocationsInputSchema,
  queryCodeLocationsResultSchema,
  readCodeSymbolsInputSchema,
  readCodeTargetResultSchema,
  searchWorkspaceTextInputSchema,
  syncCodeIntelligenceDocumentsInputSchema,
} from './code-intelligence.js'

const validHash = 'a'.repeat(64)

describe('code-intelligence contracts', () => {
  it('enforces strict objects and UTF-16 range ordering', () => {
    expect(attachCodeIntelligenceInputSchema.safeParse({ sessionId: 'sess-1' }).success).toBe(true)
    expect(
      attachCodeIntelligenceInputSchema.safeParse({ sessionId: 'sess-1', extra: 1 }).success,
    ).toBe(false)

    expect(
      codeRangeSchema.safeParse({
        start: { line: 2, character: 4 },
        end: { line: 2, character: 4 },
      }).success,
    ).toBe(true)
    expect(
      codeRangeSchema.safeParse({
        start: { line: 3, character: 0 },
        end: { line: 2, character: 9 },
      }).success,
    ).toBe(false)
    expect(
      codeRangeSchema.safeParse({
        start: { line: 2, character: 5 },
        end: { line: 2, character: 4 },
      }).success,
    ).toBe(false)
  })

  it('rejects sensitive paths, raw text injection, and newline/NUL search queries', () => {
    expect(
      syncCodeIntelligenceDocumentsInputSchema.safeParse({
        sessionId: 's1',
        leaseId: 'l1',
        documents: [{ relativePath: '.env', sourceKind: 'file' }],
      }).success,
    ).toBe(false)
    expect(
      syncCodeIntelligenceDocumentsInputSchema.safeParse({
        sessionId: 's1',
        leaseId: 'l1',
        documents: [{ relativePath: 'src/app.ts', sourceKind: 'file', text: 'injected' }],
      }).success,
    ).toBe(false)
    // Rejects duplicate relativePath entries in one sync batch (A7)
    expect(
      syncCodeIntelligenceDocumentsInputSchema.safeParse({
        sessionId: 's1',
        leaseId: 'l1',
        documents: [
          { relativePath: 'src/app.ts', sourceKind: 'file' },
          { relativePath: 'src/app.ts', sourceKind: 'diff_modified' },
        ],
      }).success,
    ).toBe(false)

    expect(
      searchWorkspaceTextInputSchema.safeParse({
        sessionId: 's1',
        operationId: 'op-1',
        query: 'hello\nworld',
      }).success,
    ).toBe(false)
    expect(
      searchWorkspaceTextInputSchema.safeParse({
        sessionId: 's1',
        operationId: 'op-1',
        query: 'hello\0world',
      }).success,
    ).toBe(false)
    expect(
      searchWorkspaceTextInputSchema.safeParse({
        sessionId: 's1',
        operationId: 'op-1',
        query: 'calcTax',
        caseSensitive: true,
        wholeWord: true,
      }).success,
    ).toBe(true)
  })

  it('validates custom server bounds, scope/projectId coupling, and plain JSON initializationOptions', () => {
    const base = {
      id: 'java-jdtls',
      displayName: 'Java (jdtls)',
      languageIds: ['java'],
      fileExtensions: ['.java'],
      executablePath: '/usr/local/bin/jdtls',
      args: ['--stdio'],
      enabled: true,
      scope: 'global' as const,
    }
    expect(customCodeServerSchema.safeParse(base).success).toBe(true)
    // Cannot shadow builtin IDs
    expect(customCodeServerSchema.safeParse({ ...base, id: 'typescript' }).success).toBe(false)
    // Scope/projectId mismatch
    expect(
      customCodeServerSchema.safeParse({ ...base, scope: 'project', projectId: undefined }).success,
    ).toBe(false)
    expect(
      customCodeServerSchema.safeParse({ ...base, scope: 'global', projectId: 'proj-1' }).success,
    ).toBe(false)
    // Oversized initializationOptions (> 16 KiB)
    expect(
      customCodeServerSchema.safeParse({
        ...base,
        initializationOptions: { blob: 'x'.repeat(17000) },
      }).success,
    ).toBe(false)
    // __proto__ rejection
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}')
    expect(
      customCodeServerSchema.safeParse({
        ...base,
        initializationOptions: protoPayload,
      }).success,
    ).toBe(false)
  })

  it('enforces uniqueness and capacity caps in settings and list results', () => {
    expect(
      codeIntelligenceSettingsSchema.safeParse({
        revision: 1,
        servers: [
          { serverId: 'python', enabled: true },
          { serverId: 'python', enabled: false },
        ],
        projectOverrides: [],
        customServers: [],
      }).success,
    ).toBe(false)

    expect(
      readCodeSymbolsInputSchema.safeParse({
        sessionId: 's1',
        leaseId: 'l1',
        operationId: 'op-1',
        kind: 'document',
      }).success,
    ).toBe(false)
    expect(
      readCodeSymbolsInputSchema.safeParse({
        sessionId: 's1',
        leaseId: 'l1',
        operationId: 'op-1',
        kind: 'workspace',
        query: 'Session',
      }).success,
    ).toBe(true)

    expect(
      queryCodeLocationsInputSchema.safeParse({
        sessionId: 's1',
        leaseId: 'l1',
        operationId: 'op-1',
        kind: 'definition',
        relativePath: 'src/index.ts',
        contentHash: validHash,
        sourceKind: 'file',
        position: { line: 0, character: 0 },
      }).success,
    ).toBe(true)

    // 256 KiB byte cap on location results
    const oversizedTargets = Array.from({ length: 400 }, (_, i) => ({
      kind: 'workspace' as const,
      relativePath: `src/file-${i}.ts`,
      range: { start: { line: i, character: 0 }, end: { line: i, character: 10 } },
      selectionRange: { start: { line: i, character: 0 }, end: { line: i, character: 10 } },
      previewLine: 'x'.repeat(800),
    }))
    expect(
      queryCodeLocationsResultSchema.safeParse({
        targets: oversizedTargets,
        truncated: false,
      }).success,
    ).toBe(false)

    expect(
      configureCodeIntelligenceServerInputSchema.safeParse({
        action: 'delete_custom_server',
        expectedRevision: 0,
        serverId: 'java-jdtls',
      }).success,
    ).toBe(true)

    expect(
      readCodeTargetResultSchema.safeParse({
        targetId: 't1',
        displayName: 'lib.es5.d.ts',
        languageId: 'typescript',
        content: 'declare var x: number;',
        contentHash: validHash,
        lineCount: 1,
        byteLength: 22,
      }).success,
    ).toBe(true)
  })
})
