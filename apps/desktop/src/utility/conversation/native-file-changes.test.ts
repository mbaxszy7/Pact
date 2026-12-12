import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'

import {
  collectAgyTargetPaths,
  isAgyBrainArtifactPath,
  nativeEffectsUncertain,
  nativeFileChangesSettled,
  workspaceRelativePath,
} from './native-file-changes.js'

describe('native-file-changes retained helpers', () => {
  it('resolves safe workspace relative paths and rejects traversal outside cwd', () => {
    const root = mkdtempSync(join(tmpdir(), 'pact-nfc-rel-'))
    try {
      expect(workspaceRelativePath('src/app.ts', root)).toBe('src/app.ts')
      expect(workspaceRelativePath(join(root, 'nested', 'index.ts'), root)).toBe('nested/index.ts')
      expect(workspaceRelativePath('../outside.ts', root)).toBeUndefined()
      expect(workspaceRelativePath('/etc/passwd', root)).toBeUndefined()
      expect(workspaceRelativePath('.', root)).toBeUndefined()
      expect(workspaceRelativePath('bad\0path.ts', root)).toBeUndefined()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('recognizes Antigravity brain artifacts strictly inside the owning session brain dir', () => {
    const root = mkdtempSync(join(tmpdir(), 'pact-nfc-brain-'))
    const cwd = join(root, 'workspace')
    const appDataDir = join(root, 'appdata')
    const brainDir = join(appDataDir, 'brain', 'sid-123')
    mkdirSync(cwd, { recursive: true })
    mkdirSync(brainDir, { recursive: true })
    try {
      expect(
        isAgyBrainArtifactPath(
          join(brainDir, 'implementation_plan.md'),
          cwd,
          appDataDir,
          'sid-123',
        ),
      ).toBe(true)
      expect(
        isAgyBrainArtifactPath(
          join(appDataDir, 'brain', 'other-session', 'plan.md'),
          cwd,
          appDataDir,
          'sid-123',
        ),
      ).toBe(false)
      expect(isAgyBrainArtifactPath(join(cwd, 'plan.md'), cwd, appDataDir, 'sid-123')).toBe(false)
      expect(
        isAgyBrainArtifactPath(join(brainDir, '../escape.md'), cwd, appDataDir, 'sid-123'),
      ).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('collects target paths and detects move targets or invalid path fields for Brain Plan authorization', () => {
    expect(
      collectAgyTargetPaths({
        args: { Path: '/brain/plan.md' },
        locations: [{ path: '/brain/plan.md' }],
      }),
    ).toEqual({
      paths: ['/brain/plan.md'],
      complete: true,
      hasMoveTarget: false,
    })

    expect(
      collectAgyTargetPaths({
        args: { Source: '/brain/a.md', Destination: '/workspace/b.md' },
      }),
    ).toEqual({
      paths: ['/brain/a.md', '/workspace/b.md'],
      complete: true,
      hasMoveTarget: true,
    })

    expect(
      collectAgyTargetPaths({
        args: { Path: 42 },
      }),
    ).toEqual({
      paths: [],
      complete: false,
      hasMoveTarget: false,
    })
  })

  it('forwards nativeEffectsUncertain and nativeFileChangesSettled safely even if host throws', () => {
    const recordUncertainEffects = vi.fn<(reason: string, scope?: string) => void>()
    const reportNativeEffects =
      vi.fn<
        (report: { runId: string; generation?: string; state: string; reason?: string }) => void
      >()
    nativeEffectsUncertain(
      { host: { effects: { recordUncertainEffects } } },
      'background work unconfirmed',
      'unlisted',
    )
    expect(recordUncertainEffects).toHaveBeenCalledWith('background work unconfirmed', 'unlisted')

    nativeFileChangesSettled(
      {
        runId: 'run-1',
        nativeGeneration: 'gen-1',
        host: { effects: { reportNativeEffects } },
      },
      'settled',
      'native_work_drained',
    )
    expect(reportNativeEffects).toHaveBeenCalledWith({
      runId: 'run-1',
      generation: 'gen-1',
      state: 'settled',
      reason: 'native_work_drained',
    })

    const fallbackUncertain = vi.fn<(reason: string, scope?: string) => void>()
    nativeFileChangesSettled(
      {
        runId: 'run-2',
        host: {
          effects: {
            reportNativeEffects: () => {
              throw new Error('boom')
            },
            recordUncertainEffects: fallbackUncertain,
          },
        },
      },
      'settled',
    )
    expect(fallbackUncertain).toHaveBeenCalledOnce()
  })
})
