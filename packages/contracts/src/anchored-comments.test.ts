import { describe, expect, it } from 'vitest'

import {
  buildFileLineRangeCommentAnchor,
  commentAnchorSchema,
  extractFileCommentQuote,
  MAX_COMMENT_QUOTE_LENGTH,
} from './anchored-comments.js'

const anchor = {
  type: 'message',
  messageId: '00000000-0000-4000-8000-000000000001',
  contentHash: 'a'.repeat(64),
  textBasis: 'markdown-visible-v2',
  startOffset: 0,
  endOffset: 4,
  quote: 'Plan',
}
describe('versioned plan Comment references', () => {
  it('keeps ordinary Message anchors compatible and accepts one exact plan source', () => {
    expect(commentAnchorSchema.parse(anchor)).toEqual(anchor)
    const plan = { runId: '00000000-0000-4000-8000-000000000002', version: 1 }
    expect(commentAnchorSchema.parse({ ...anchor, plan })).toEqual({ ...anchor, plan })
  })
  it.each([
    { runId: 'invalid', version: 1 },
    { runId: '00000000-0000-4000-8000-000000000002', version: 0 },
    { runId: '00000000-0000-4000-8000-000000000002', version: 1, content: 'forged authority' },
  ])('rejects an invalid or unowned source descriptor %j', (plan) => {
    expect(commentAnchorSchema.safeParse({ ...anchor, plan }).success).toBe(false)
  })
})

describe('buildFileLineRangeCommentAnchor', () => {
  const hash = 'b'.repeat(64)

  it('builds exact single-line and multi-line anchors with CRLF, anchorPath, and explicit Windows separator normalization', () => {
    const content = 'first line\r\nsecond line\r\nthird line'
    const single = buildFileLineRangeCommentAnchor(
      { relativePath: 'src\\util\\math.ts', content, contentHash: hash },
      2,
      undefined,
      { pathSeparator: '\\' },
    )
    expect(single.ok).toBe(true)
    if (!single.ok) return
    expect(single.quoteTruncated).toBe(false)
    expect(single.anchor).toEqual({
      type: 'file',
      path: 'src/util/math.ts',
      contentHash: hash,
      startLine: 2,
      startColumn: 1,
      endLine: 2,
      endColumn: 12,
      quote: 'second line',
    })
    expect(extractFileCommentQuote(content, single.anchor)).toBe(single.anchor.quote)

    const withAnchorPath = buildFileLineRangeCommentAnchor(
      {
        relativePath: 'src\\util\\math.ts',
        anchorPath: 'src/util/math.ts',
        content,
        contentHash: hash,
      },
      2,
    )
    expect(withAnchorPath.ok).toBe(true)
    if (!withAnchorPath.ok) return
    expect(withAnchorPath.anchor.path).toBe('src/util/math.ts')

    // Missing anchorPath without explicit Windows separator returns invalid_path (both literal backslash and plain relative paths).
    expect(
      buildFileLineRangeCommentAnchor(
        { relativePath: 'a\\b.md', content, contentHash: hash },
        1,
        2,
      ),
    ).toMatchObject({ ok: false, reason: 'invalid_path' })
    expect(
      buildFileLineRangeCommentAnchor(
        { relativePath: 'src/util/math.ts', content, contentHash: hash },
        1,
        2,
      ),
    ).toMatchObject({ ok: false, reason: 'invalid_path' })

    const multi = buildFileLineRangeCommentAnchor(
      {
        relativePath: 'src/util/math.ts',
        anchorPath: 'src/util/math.ts',
        content,
        contentHash: hash,
      },
      1,
      3,
    )
    expect(multi.ok).toBe(true)
    if (!multi.ok) return
    expect(multi.anchor.quote).toBe('first line\nsecond line\nthird line')
    expect(extractFileCommentQuote(content, multi.anchor)).toBe(multi.anchor.quote)

    // Non-integer / NaN coordinates return undefined instead of coercing inside String.slice.
    expect(
      extractFileCommentQuote(content, {
        startLine: 1,
        startColumn: 1.5,
        endLine: 1,
        endColumn: 4,
      }),
    ).toBeUndefined()
    expect(
      extractFileCommentQuote(content, {
        startLine: 1,
        startColumn: Number.NaN,
        endLine: 1,
        endColumn: 4,
      }),
    ).toBeUndefined()
    expect(
      extractFileCommentQuote(content, {
        startLine: 1,
        startColumn: 1,
        endLine: 1,
        endColumn: Number.POSITIVE_INFINITY,
      }),
    ).toBeUndefined()
  })

  it('expands single empty lines across an adjacent newline and rejects 0-byte or external files', () => {
    const content = 'alpha\n\nbeta\n'
    const middleEmpty = buildFileLineRangeCommentAnchor(
      {
        relativePath: 'src/empty-lines.ts',
        anchorPath: 'src/empty-lines.ts',
        content,
        contentHash: hash,
      },
      2,
    )
    expect(middleEmpty.ok).toBe(true)
    if (!middleEmpty.ok) return
    expect(middleEmpty.anchor.startLine).toBe(2)
    expect(middleEmpty.anchor.endLine).toBe(3)
    expect(middleEmpty.anchor.endColumn).toBe(1)
    expect(middleEmpty.anchor.quote).toBe('\n')
    expect(extractFileCommentQuote(content, middleEmpty.anchor)).toBe('\n')

    const trailingEmpty = buildFileLineRangeCommentAnchor(
      {
        relativePath: 'src/empty-lines.ts',
        anchorPath: 'src/empty-lines.ts',
        content,
        contentHash: hash,
      },
      4,
    )
    expect(trailingEmpty.ok).toBe(true)
    if (!trailingEmpty.ok) return
    expect(trailingEmpty.anchor.startLine).toBe(3)
    expect(trailingEmpty.anchor.startColumn).toBe(5)
    expect(trailingEmpty.anchor.endLine).toBe(4)
    expect(trailingEmpty.anchor.endColumn).toBe(1)
    expect(trailingEmpty.anchor.quote).toBe('\n')
    expect(extractFileCommentQuote(content, trailingEmpty.anchor)).toBe('\n')

    expect(
      buildFileLineRangeCommentAnchor(
        { relativePath: 'src/zero.ts', anchorPath: 'src/zero.ts', content: '', contentHash: hash },
        1,
      ),
    ).toMatchObject({ ok: false, reason: 'empty_file' })

    expect(
      buildFileLineRangeCommentAnchor(
        { relativePath: '../outside.ts', content: 'x', contentHash: hash, isExternal: true },
        1,
      ),
    ).toMatchObject({ ok: false, reason: 'external_file' })

    expect(
      buildFileLineRangeCommentAnchor(
        {
          relativePath: 'src/a.ts',
          anchorPath: 'src/a.ts',
          content: 'only one line',
          contentHash: hash,
        },
        2,
      ),
    ).toMatchObject({ ok: false, reason: 'line_out_of_range' })
  })

  it('deterministically narrows quotes exceeding MAX_COMMENT_QUOTE_LENGTH without splitting UTF-16 surrogate pairs', () => {
    // Place a 2-unit emoji straddling index 19,999..20,000 so naive slice(0, 20000) would split it.
    const longLine = `${'a'.repeat(MAX_COMMENT_QUOTE_LENGTH - 1)}😀tail`
    const content = `${longLine}\nsecond line`
    const built = buildFileLineRangeCommentAnchor(
      { relativePath: 'src/huge.ts', anchorPath: 'src/huge.ts', content, contentHash: hash },
      1,
      2,
    )
    expect(built.ok).toBe(true)
    if (!built.ok) return
    expect(built.quoteTruncated).toBe(true)
    expect(built.anchor.quote.length).toBe(MAX_COMMENT_QUOTE_LENGTH - 1)
    expect(built.anchor.endLine).toBe(1)
    expect(built.anchor.endColumn).toBe(MAX_COMMENT_QUOTE_LENGTH)
    expect(extractFileCommentQuote(content, built.anchor)).toBe(built.anchor.quote)

    // Multi-line span exceeding 20,000 chars across several lines.
    const multiContent = Array.from({ length: 30 }, (_, i) => `line-${i}-${'x'.repeat(1000)}`).join(
      '\n',
    )
    const multiBuilt = buildFileLineRangeCommentAnchor(
      {
        relativePath: 'src/huge-multi.ts',
        anchorPath: 'src/huge-multi.ts',
        content: multiContent,
        contentHash: hash,
      },
      1,
      30,
    )
    expect(multiBuilt.ok).toBe(true)
    if (!multiBuilt.ok) return
    expect(multiBuilt.quoteTruncated).toBe(true)
    expect(multiBuilt.anchor.quote.length).toBe(MAX_COMMENT_QUOTE_LENGTH)
    expect(extractFileCommentQuote(multiContent, multiBuilt.anchor)).toBe(multiBuilt.anchor.quote)
  })
})

describe('Code Trail file comment anchor snapshots (R01/R02)', () => {
  const trailId = '11111111-1111-4111-8111-111111111111'
  const stepId = '22222222-2222-4222-8222-222222222222'
  const baseFileAnchor = {
    type: 'file' as const,
    path: 'src/auth/token-guard.ts',
    contentHash: 'c'.repeat(64),
    startLine: 10,
    startColumn: 1,
    endLine: 12,
    endColumn: 2,
    quote: 'return token',
  }

  it('accepts legacy/input, standalone snapshot, and full 7-field step snapshot shapes', () => {
    expect(
      commentAnchorSchema.parse({
        ...baseFileAnchor,
        trail: { trailId },
      }),
    ).toMatchObject({ trail: { trailId } })

    expect(
      commentAnchorSchema.parse({
        ...baseFileAnchor,
        trail: { trailId, stepId },
      }),
    ).toMatchObject({ trail: { trailId, stepId } })

    const standalone = {
      trailId,
      trailTitle: 'Single-Flight Auth Trail',
      totalSteps: 3,
    }
    expect(commentAnchorSchema.parse({ ...baseFileAnchor, trail: standalone })).toMatchObject({
      trail: standalone,
    })

    const fullStep = {
      trailId,
      trailTitle: 'Single-Flight Auth Trail',
      totalSteps: 3,
      stepId,
      stepNumber: 2,
      stepTitle: 'Share inFlightRefresh promise',
      stepBody: 'Always clear `inFlightRefresh` inside `.finally()`.',
    }
    expect(commentAnchorSchema.parse({ ...baseFileAnchor, trail: fullStep })).toMatchObject({
      trail: fullStep,
    })
  })

  it.each([
    {
      label: 'stepNumber > totalSteps',
      trail: {
        trailId,
        trailTitle: 'T',
        totalSteps: 2,
        stepId,
        stepNumber: 3,
        stepTitle: 'S',
        stepBody: 'B',
      },
    },
    {
      label: 'step snapshot missing stepBody',
      trail: { trailId, trailTitle: 'T', totalSteps: 2, stepId, stepNumber: 1, stepTitle: 'S' },
    },
    {
      label: 'standalone snapshot with stepId',
      trail: { trailId, trailTitle: 'T', totalSteps: 2, stepId },
    },
    { label: 'partial trailTitle without totalSteps', trail: { trailId, trailTitle: 'T' } },
    {
      label: 'step details without stepId',
      trail: {
        trailId,
        trailTitle: 'T',
        totalSteps: 2,
        stepNumber: 1,
        stepTitle: 'S',
        stepBody: 'B',
      },
    },
  ])('rejects invalid Code Trail snapshot shape: $label', ({ trail }) => {
    expect(commentAnchorSchema.safeParse({ ...baseFileAnchor, trail }).success).toBe(false)
  })
})
