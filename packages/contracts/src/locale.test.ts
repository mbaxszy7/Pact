import { describe, expect, it } from 'vitest'

import {
  appErrorSchema,
  classifyCollaborationNotice,
  classifyWorkspaceArchiveMessage,
  COLLABORATION_PLAN_SYNC_FAILURE_NOTICE,
  errorMessageKeySchema,
  errorMessageParamsSchema,
  IPC_CHANNELS,
  localeGetInputSchema,
  localePreferenceSchema,
  localeSnapshotSchema,
  localeUpdateInputSchema,
  SUPPORTED_UI_LOCALES,
  UI_LANGUAGE_NATIVE_LABELS,
  utilityRequestSchema,
  utilityResponseSchema,
  workspaceSearchHitSchema,
} from './index.js'

describe('@pact/contracts locale & structured i18n schemas', () => {
  it('locks initial supported locales to en and zh-Hans with native endonyms', () => {
    expect(SUPPORTED_UI_LOCALES).toEqual(['en', 'zh-Hans'])
    expect(UI_LANGUAGE_NATIVE_LABELS).toEqual({
      en: 'English',
      'zh-Hans': '简体中文',
    })
    expect(IPC_CHANNELS.localeGet).toBe('pact:locale:get')
    expect(IPC_CHANNELS.localeUpdate).toBe('pact:locale:update')
    expect(IPC_CHANNELS.localeChanged).toBe('pact:locale:changed')
  })

  it('accepts system and forward-compatible 2..35 char BCP-47 preference tags while restricting updates to supported locales', () => {
    expect(localePreferenceSchema.parse('system')).toBe('system')
    expect(localePreferenceSchema.parse('en')).toBe('en')
    expect(localePreferenceSchema.parse('zh-Hans')).toBe('zh-Hans')
    expect(localePreferenceSchema.parse('ja-JP')).toBe('ja-JP')
    expect(localePreferenceSchema.parse('zh-Hans-CN')).toBe('zh-Hans-CN')
    expect(localePreferenceSchema.safeParse('').success).toBe(false)
    expect(localePreferenceSchema.safeParse('x').success).toBe(false)
    expect(localePreferenceSchema.safeParse('a'.repeat(36)).success).toBe(false)
    expect(localePreferenceSchema.safeParse('zh_CN.UTF-8').success).toBe(false)

    expect(
      localeUpdateInputSchema.safeParse({ expectedRevision: 0, preference: 'system' }).success,
    ).toBe(true)
    expect(
      localeUpdateInputSchema.safeParse({ expectedRevision: 1, preference: 'zh-Hans' }).success,
    ).toBe(true)
    expect(
      localeUpdateInputSchema.safeParse({ expectedRevision: 1, preference: 'zh-CN' }).success,
    ).toBe(false)
    expect(
      localeUpdateInputSchema.safeParse({ expectedRevision: 1, preference: 'fr' }).success,
    ).toBe(false)
    expect(localeGetInputSchema.parse({})).toEqual({})
    expect(localeGetInputSchema.parse({ refresh: true })).toEqual({ refresh: true })
  })

  it('validates LocaleSnapshot and Utility locale RPC envelopes with requestId', () => {
    const requestId = '11111111-1111-4111-8111-111111111111'
    expect(
      utilityRequestSchema.parse({
        type: 'locale.get.request',
        requestId,
      }),
    ).toEqual({ type: 'locale.get.request', requestId })

    expect(
      utilityRequestSchema.parse({
        type: 'locale.update.request',
        requestId,
        input: { expectedRevision: 2, preference: 'zh-Hans' },
      }),
    ).toEqual({
      type: 'locale.update.request',
      requestId,
      input: { expectedRevision: 2, preference: 'zh-Hans' },
    })

    expect(
      utilityResponseSchema.parse({
        type: 'locale.response',
        requestId,
        result: { ok: true, value: { preference: 'zh-Hans', revision: 3 } },
      }),
    ).toEqual({
      type: 'locale.response',
      requestId,
      result: { ok: true, value: { preference: 'zh-Hans', revision: 3 } },
    })

    expect(
      localeSnapshotSchema.parse({
        requested: { preference: 'system', revision: 0 },
        effective: {
          locale: 'zh-Hans',
          systemLocale: 'zh-Hans',
          direction: 'ltr',
          revision: 0,
        },
        projectionVersion: 1,
        reconciliationRequired: false,
      }),
    ).toMatchObject({
      effective: { locale: 'zh-Hans', direction: 'ltr' },
      reconciliationRequired: false,
    })
  })

  it('enforces open-bounded structured translation keys and params on AppError and search display fields', () => {
    expect(errorMessageKeySchema.parse('locale.error.unavailable')).toBe('locale.error.unavailable')
    expect(errorMessageKeySchema.safeParse('a'.repeat(97)).success).toBe(false)
    expect(errorMessageKeySchema.safeParse('Bad Key').success).toBe(false)

    expect(errorMessageParamsSchema.parse({ count: 3, revision: '4', flag: true })).toEqual({
      count: 3,
      revision: '4',
      flag: true,
    })
    expect(
      errorMessageParamsSchema.safeParse({
        a: 1,
        b: 2,
        c: 3,
        d: 4,
        e: 5,
        f: 6,
        g: 7,
        h: 8,
        i: 9,
      }).success,
    ).toBe(false)
    expect(errorMessageParamsSchema.safeParse({ detail: 'x'.repeat(257) }).success).toBe(false)

    expect(
      appErrorSchema.parse({
        code: 'CONFLICT',
        message: 'Language settings changed elsewhere.',
        messageKey: 'locale.error.conflict',
        messageParams: { revision: '5' },
      }),
    ).toMatchObject({
      code: 'CONFLICT',
      messageKey: 'locale.error.conflict',
      messageParams: { revision: '5' },
    })

    expect(
      workspaceSearchHitSchema.parse({
        id: 'worktree:wt-1',
        kind: 'worktree',
        projectId: '22222222-2222-4222-8222-222222222222',
        worktreeId: '33333333-3333-4333-8333-333333333333',
        title: 'feature/i18n',
        snippet: 'feature/i18n',
        worktreeBaseRef: 'origin/'.concat('a'.repeat(155)),
        worktreeOwnerTitle: 'New session',
        worktreeOwnerPlaceholderKind: 'session',
        worktreeStatus: 'preserved',
      }),
    ).toMatchObject({
      worktreeOwnerPlaceholderKind: 'session',
      worktreeStatus: 'preserved',
    })
  })

  it('classifies canonical collaboration notices and workspace archive messages without guessing dynamic diagnostics', () => {
    expect(classifyCollaborationNotice(COLLABORATION_PLAN_SYNC_FAILURE_NOTICE)).toEqual({
      messageKey: 'collaboration.notice.plan_sync_failed',
    })
    expect(classifyCollaborationNotice('The review returned conflicting results.')).toEqual({
      messageKey: 'collaboration.notice.review_verdict_conflict',
    })
    expect(classifyCollaborationNotice('Custom dynamic CLI stderr line')).toBeUndefined()
    expect(classifyCollaborationNotice(undefined)).toBeUndefined()

    expect(
      classifyWorkspaceArchiveMessage(
        'Close running project terminals before archiving this project. Nothing was stopped.',
      ),
    ).toEqual({ messageKey: 'archive.blocked.terminals_running' })
    expect(
      classifyWorkspaceArchiveMessage(
        'Pact closed before this archive finished. It has not been resumed. Check the remaining native work.',
      ),
    ).toEqual({ messageKey: 'archive.receipt.interrupted_on_close' })
    expect(classifyWorkspaceArchiveMessage('Arbitrary git stderr output')).toBeUndefined()
  })
})
