import { describe, expect, it, vi } from 'vitest'

import { COMPOSER_DRAFT_ITEMS } from './composer-capacity'
import { ComposerResidencyStore, type ComposerResidencyTransport } from './composer-residency-store'

function createTransport() {
  const uploadImage = vi.fn<ComposerResidencyTransport['uploadImage']>()
  const chooseImages = vi.fn<ComposerResidencyTransport['chooseImages']>()
  const releaseImage = vi.fn<(sessionId: string, imageId: string) => void>()
  const releasePreparedInput = vi.fn<(sessionId: string, inputId: string) => void>()
  const transport: ComposerResidencyTransport = {
    uploadImage,
    chooseImages,
    releaseImage,
    releasePreparedInput,
  }
  return { transport, uploadImage, chooseImages, releaseImage, releasePreparedInput }
}

describe('ComposerResidencyStore (pure TS cross-session owner)', () => {
  it('tracks LRU order, prunes clean inactive drafts, and preserves dirty drafts across session switches', () => {
    const onNotice = vi.fn<(message: string) => void>()
    const { transport } = createTransport()
    const store = new ComposerResidencyStore({
      activeSessionId: 's1',
      onNotice,
      transport,
    })

    store.setComposer('s1', 'Dirty draft in s1')
    store.setActiveSession('s2')
    store.setComposer('s2', '') // Clean/empty draft in s2
    store.setActiveSession('s3')
    store.setComposer('s3', 'Dirty draft in s3')

    // Clean inactive draft s2 is evicted while dirty drafts s1 and s3 remain intact.
    expect(store.getDraft('s2')).toBeUndefined()
    expect(store.getDraft('s1')?.text).toBe('Dirty draft in s1')
    expect(store.getDraft('s3')?.text).toBe('Dirty draft in s3')
    expect(store.getLruSessionOrder()).toEqual(['s1', 's3'])

    // Revisiting s1 moves it to the most-recently-used tail.
    store.setActiveSession('s1')
    expect(store.getLruSessionOrder()).toEqual(['s3', 's1'])
    expect(onNotice).not.toHaveBeenCalled()
    store.dispose()
  })

  it('enforces the 512-item residency cap without discarding existing dirty drafts and deduplicates notices', () => {
    const onNotice = vi.fn<(message: string) => void>()
    const { transport } = createTransport()
    const store = new ComposerResidencyStore({
      activeSessionId: 'session-0',
      onNotice,
      transport,
    })

    for (let index = 0; index < COMPOSER_DRAFT_ITEMS; index += 1) {
      const id = `session-${index}`
      store.setActiveSession(id)
      expect(store.putDraft(id, { text: `draft-${index}`, revision: 1 })).toBe(true)
    }
    expect(Object.keys(store.getDraftsBySession())).toHaveLength(COMPOSER_DRAFT_ITEMS)

    // The 513th dirty draft exceeds COMPOSER_DRAFT_ITEMS and is rejected cleanly with one notice.
    store.setActiveSession('session-overflow-1')
    expect(store.putDraft('session-overflow-1', { text: 'overflow-1', revision: 1 })).toBe(false)
    expect(store.putDraft('session-overflow-2', { text: 'overflow-2', revision: 1 })).toBe(false)
    expect(onNotice).toHaveBeenCalledTimes(1)
    expect(onNotice).toHaveBeenCalledWith(
      'Open drafts and pending messages need too much memory. Your previous draft was kept.',
    )
    expect(store.getDraft('session-0')?.text).toBe('draft-0')
    store.dispose()
  })

  it('settles matching submissions cleanly while preserving concurrent follow-up edits', () => {
    const onNotice = vi.fn<(message: string) => void>()
    const { transport } = createTransport()
    const store = new ComposerResidencyStore({
      activeSessionId: 's1',
      onNotice,
      transport,
    })

    // Case 1: Exact snapshot & revision match -> clears composer text.
    store.setComposer('s1', 'Hello')
    const draft1 = store.getDraft('s1')!
    store.setPendingSubmission('s1', {
      kind: 'message',
      sourceDocument: draft1,
      imageIds: [],
      composerRevision: draft1.revision ?? 1,
      operationId: 'op-1',
      clientMessageId: 'msg-1',
      content: 'Hello',
      composerSnapshot: 'Hello',
      commentIds: [],
      expectedCommentsRevision: 0,
    })
    store.updateSessionOperations('s1', () => ({ sendingOperationId: 'op-1' }))
    store.settleSubmission('s1', 'msg-1')
    expect(store.getDraft('s1')?.text).toBe('')
    expect(store.getOperations('s1')?.sendingOperationId).toBeUndefined()

    // Case 2: Concurrent edit before ACK -> preserves newer draft text and strips consumed receipt.
    store.putDraft('s1', {
      text: 'Returned text',
      revision: 5,
      returnedInputOperationId: 'ret-1',
    })
    const draft2 = store.getDraft('s1')!
    store.setPendingSubmission('s1', {
      kind: 'message',
      sourceDocument: draft2,
      imageIds: [],
      composerRevision: 5,
      returnedInputOperationId: 'ret-1',
      operationId: 'op-2',
      clientMessageId: 'msg-2',
      content: 'Returned text',
      composerSnapshot: 'Returned text',
      commentIds: [],
      expectedCommentsRevision: 0,
    })
    store.putDraft('s1', {
      text: 'Returned text + user follow-up',
      revision: 6,
      returnedInputOperationId: 'ret-1',
    })
    store.settleSubmission('s1', 'msg-2')
    expect(store.getDraft('s1')?.text).toBe('Returned text + user follow-up')
    expect(store.getDraft('s1')?.returnedInputOperationId).toBeUndefined()
    store.dispose()
  })

  it('aborts in-flight restoration and releases unpinned draft images and prepared inputs on dispose', () => {
    const onNotice = vi.fn<(message: string) => void>()
    const { transport, releaseImage, releasePreparedInput } = createTransport()
    const store = new ComposerResidencyStore({
      activeSessionId: 's1',
      onNotice,
      transport,
    })

    const returnController = new AbortController()
    store.setReturnOperation({ sessionId: 's1', controller: returnController })
    expect(store.getSnapshot().restoringInput).toBe(true)

    const prepController = new AbortController()
    store.putDraft('s1', {
      text: 'with images',
      revision: 1,
      images: [
        {
          id: 'local-1',
          name: 'a.png',
          status: 'ready',
          image: {
            id: 'img-unpinned',
            name: 'a.png',
            mediaType: 'image/png',
            bytes: 128,
            width: 10,
            height: 10,
            sha256: 'a'.repeat(64),
          },
        },
        {
          id: 'local-2',
          name: 'b.png',
          status: 'ready',
          image: {
            id: 'img-pinned',
            name: 'b.png',
            mediaType: 'image/png',
            bytes: 128,
            width: 10,
            height: 10,
            sha256: 'b'.repeat(64),
          },
        },
      ],
    })
    store.setPendingSubmission('s1', {
      kind: 'message',
      sourceDocument: store.getDraft('s1')!,
      imageIds: ['img-pinned'],
      inputId: 'prepared-input-1',
      inputPreparation: prepController,
      operationId: 'op-3',
      clientMessageId: 'msg-3',
      content: 'with images',
      composerSnapshot: 'with images',
      commentIds: [],
      expectedCommentsRevision: 0,
    })

    store.dispose()

    expect(returnController.signal.aborted).toBe(true)
    expect(prepController.signal.aborted).toBe(true)
    expect(releaseImage).toHaveBeenCalledTimes(1)
    expect(releaseImage).toHaveBeenCalledWith('s1', 'img-unpinned')
    expect(releasePreparedInput).toHaveBeenCalledTimes(1)
    expect(releasePreparedInput).toHaveBeenCalledWith('s1', 'prepared-input-1')
    expect(store.getSnapshot().draftsBySession).toEqual({})
    expect(store.getSnapshot().restoringInput).toBe(false)
  })

  it('preserves newer drafts after @Main unconfirmed receipt even if empty draft was pruned and retyped', () => {
    const onNotice = vi.fn<(message: string) => void>()
    const { transport } = createTransport()
    const store = new ComposerResidencyStore({
      activeSessionId: 'side-a',
      onNotice,
      transport,
    })

    store.setComposer('side-a', 'First @Main message')
    const submittedDoc = store.getDraft('side-a')!
    const submittedRev = submittedDoc.revision!
    expect(store.pinSubmittedDraft('side-a', 'sync-op-1', submittedDoc, [])).toBe(true)

    // User clears side-a, edits side-b, then returns to side-a and writes a brand-new message with skills.
    store.setComposer('side-a', '')
    store.setActiveSession('side-b')
    store.setComposer('side-b', 'Editing B')
    store.setActiveSession('side-a')
    store.setComposer('side-a', 'Brand new follow-up')
    store.setComposerSkills('side-a', [
      { id: 'skill-1', agentId: 'codex', name: 'audit', start: 0, end: 6 },
    ])

    // Late receipt for sync-op-1 MUST NOT clear the newly typed draft or its skills.
    store.clearSubmittedDraft('side-a', submittedRev, [], {
      operationId: 'sync-op-1',
      expectedDocument: submittedDoc,
    })
    expect(store.getDraft('side-a')?.text).toBe('Brand new follow-up')
    expect(store.getDraft('side-a')?.skills).toHaveLength(1)
    store.dispose()
  })

  it('bounds lruOrder to resident drafts only, allows metadata-only image updates on 300k-char drafts, and fences superseded image choosers', async () => {
    const onNotice = vi.fn<(message: string) => void>()
    const { transport, uploadImage, chooseImages, releaseImage } = createTransport()
    const store = new ComposerResidencyStore({
      activeSessionId: 'browse-0',
      onNotice,
      transport,
    })

    // 1) Browsing >512 draft-less sessions does NOT grow lruOrder.
    for (let i = 0; i < 600; i += 1) {
      store.setActiveSession(`browse-${i}`)
    }
    expect(store.getLruSessionOrder()).toEqual([])

    // 2) Metadata-only image readiness update succeeds after pasting 300,000 ASCII chars.
    const uploadGate = Promise.withResolvers<{
      id: string
      name: string
      mediaType: 'image/png'
      bytes: number
      width: number
      height: number
      sha256: string
    }>()
    uploadImage.mockReturnValueOnce(uploadGate.promise)
    const file = new File([new Uint8Array([1, 2, 3])], 'shot.png', { type: 'image/png' })
    const uploadWork = store.addComposerImages('browse-599', [file])
    store.setComposer('browse-599', 'a'.repeat(300_000))
    uploadGate.resolve({
      id: crypto.randomUUID(),
      name: 'shot.png',
      mediaType: 'image/png',
      bytes: 128,
      width: 10,
      height: 10,
      sha256: 'b'.repeat(64),
    })
    await uploadWork
    expect(store.getDraft('browse-599')?.images?.[0]?.status).toBe('ready')
    expect(store.getDraft('browse-599')?.text.length).toBe(300_000)

    // 3) Superseded chooseComposerImages A cannot clear B's ownership or choosingImages flag.
    const chooserA =
      Promise.withResolvers<Awaited<ReturnType<ComposerResidencyTransport['chooseImages']>>>()
    const chooserB =
      Promise.withResolvers<Awaited<ReturnType<ComposerResidencyTransport['chooseImages']>>>()
    chooseImages.mockReturnValueOnce(chooserA.promise).mockReturnValueOnce(chooserB.promise)
    const imgAId = crypto.randomUUID()
    const imgBId = crypto.randomUUID()

    const pickA = store.chooseComposerImages('s-pick')
    store.abortSessionImagePreparation('s-pick')
    const pickB = store.chooseComposerImages('s-pick')
    expect(store.getOperations('s-pick')?.choosingImages).toBe(true)

    chooserA.resolve({
      ok: true,
      value: [
        {
          id: imgAId,
          name: 'old.png',
          mediaType: 'image/png',
          bytes: 64,
          width: 4,
          height: 4,
          sha256: 'c'.repeat(64),
        },
      ],
    })
    await pickA
    // Old chooser A released its late image and did NOT erase chooser B's ownership.
    expect(releaseImage).toHaveBeenCalledWith('s-pick', imgAId)
    expect(store.getImageChoosers().has('s-pick')).toBe(true)
    expect(store.getOperations('s-pick')?.choosingImages).toBe(true)

    chooserB.resolve({
      ok: true,
      value: [
        {
          id: imgBId,
          name: 'new.png',
          mediaType: 'image/png',
          bytes: 64,
          width: 4,
          height: 4,
          sha256: 'd'.repeat(64),
        },
      ],
    })
    await pickB
    expect(store.getOperations('s-pick')).toBeUndefined()
    expect(store.getDraft('s-pick')?.images?.map((img) => img.id)).toEqual([imgBId])
    store.dispose()
  })

  it('pre-reserves one immutable return draft at 511 other dirty drafts, rejects layout overflow before claim, and isolates image uploads behind return lock', async () => {
    const onNotice = vi.fn<(message: string) => void>()
    const { transport, uploadImage, releaseImage } = createTransport()
    const store = new ComposerResidencyStore({
      activeSessionId: 'target',
      onNotice,
      transport,
    })

    // Fill 511 other dirty drafts so target occupies the 512th document slot.
    for (let i = 0; i < 511; i += 1) {
      expect(store.putDraft(`other-${i}`, { text: `draft-${i}` })).toBe(true)
    }
    expect(store.putDraft('target', { text: '\n'.repeat(40_000) })).toBe(true)

    // Start an image upload on target before the return lock begins.
    const uploadGate = Promise.withResolvers<{
      id: string
      name: string
      mediaType: 'image/png'
      bytes: number
      width: number
      height: number
      sha256: string
    }>()
    uploadImage.mockReturnValueOnce(uploadGate.promise)
    const uploadWork = store.addComposerImages('target', [
      new File([new Uint8Array([1, 2])], 'pending.png', { type: 'image/png' }),
    ])
    const baseRevision = store.getDraft('target')!.revision!

    // Lock target for return-to-composer and pre-reserve the 512th document.
    const owner: import('./conversation-draft-helpers').ReturnedInputRead = {
      sessionId: 'target',
      controller: new AbortController(),
    }
    store.setReturnOperation(owner)

    // A 180k-line candidate passes char-length check but fails full layout capacity BEFORE claim.
    const hugeLines = store.prepareReturnDraft(owner, {
      text: '\n'.repeat(180_000),
      queueReturnOperationId: 'ret-too-big',
    })
    expect(hugeLines).toBeUndefined()

    // Normal candidate succeeds at the 512th slot and preserves object identity across claim.
    const prepared = store.prepareReturnDraft(owner, {
      text: 'restored queued input',
      queueReturnOperationId: 'ret-1',
    })
    expect(prepared).toBeDefined()
    expect(owner.draft).toBe(prepared)

    // Background upload settles while return lock is active: uploaded asset is released
    // WITHOUT mutating the old draft's revision so commitPreparedReturn still matches baseRevision.
    const uploadedId = crypto.randomUUID()
    uploadGate.resolve({
      id: uploadedId,
      name: 'pending.png',
      mediaType: 'image/png',
      bytes: 64,
      width: 4,
      height: 4,
      sha256: 'e'.repeat(64),
    })
    await uploadWork
    expect(releaseImage).toHaveBeenCalledWith('target', uploadedId)
    expect(store.getDraft('target')?.revision).toBe(baseRevision)

    // Commit installs the exact pre-reserved document without double-counting it as #513.
    expect(store.commitPreparedReturn(owner, baseRevision)).toBe(true)
    expect(store.getDraft('target')).toBe(prepared)
    expect(store.getReturnOperation()).toBeUndefined()
    expect(Object.keys(store.getDraftsBySession())).toHaveLength(512)
    store.dispose()
  })

  it('holds temporary images across draft and @Main pin until last holder exits, enforces 512 cap on remove, reclaims empty operations, and rejects post-dispose pins', () => {
    const onNotice = vi.fn<(message: string) => void>()
    const { transport, releaseImage } = createTransport()
    const store = new ComposerResidencyStore({
      activeSessionId: 'side-1',
      onNotice,
      transport,
    })

    const imgId = crypto.randomUUID()
    expect(
      store.putDraft('side-1', {
        text: 'hello @Main',
        images: [
          {
            id: imgId,
            name: 'pic.png',
            status: 'ready',
            image: {
              id: imgId,
              name: 'pic.png',
              mediaType: 'image/png',
              bytes: 64,
              width: 4,
              height: 4,
              sha256: 'f'.repeat(64),
            },
          },
        ],
      }),
    ).toBe(true)
    const submittedDoc = store.getDraft('side-1')!
    expect(
      store.pinSubmittedDraft('side-1', 'main-op-1', submittedDoc, [imgId], {
        content: 'hello',
      }),
    ).toBe(true)

    // Removing the image from the editable draft while @Main pin holds it MUST NOT release the image.
    store.removeComposerImage('side-1', imgId)
    expect(store.getDraft('side-1')?.images).toEqual([])
    expect(releaseImage).not.toHaveBeenCalled()

    // Releasing the @Main pin releases the now-unheld image exactly once.
    store.releaseSubmittedDraft('main-op-1')
    expect(releaseImage).toHaveBeenCalledTimes(1)
    expect(releaseImage).toHaveBeenCalledWith('side-1', imgId)

    // Completing sends across >512 sessions reclaims empty operationsBySession entries.
    for (let i = 0; i < 550; i += 1) {
      const sid = `op-session-${i}`
      store.updateSessionOperations(sid, (cur) => ({ ...cur, sendingOperationId: `op-${i}` }))
      store.updateSessionOperations(sid, (cur) => ({ ...cur, sendingOperationId: undefined }))
    }
    expect(Object.keys(store.getAllOperations())).toHaveLength(0)

    // Independent stripped @Main content is accounted against the 128 MiB budget.
    const hugeStripped = 'x'.repeat(70 * 1024 * 1024)
    expect(
      store.pinSubmittedDraft('side-1', 'main-op-huge', store.getDraft('side-1')!, [], {
        content: hugeStripped,
      }),
    ).toBe(false)

    // After dispose(), pinSubmittedDraft is rejected.
    store.dispose()
    expect(store.pinSubmittedDraft('side-1', 'main-op-late', submittedDoc, [])).toBe(false)
  })

  it('R10: exposes reactive pendingSubmissionsBySession snapshots, setPendingSubmissionError, and preserves draft images on error rollback', () => {
    const releaseImage = vi.fn<(sessionId: string, imageId: string) => void>()
    const store = new ComposerResidencyStore({
      activeSessionId: 's-opt',
      onNotice: () => undefined,
      transport: {
        uploadImage: async () => {
          throw new Error('unused')
        },
        chooseImages: async () => ({ ok: true, value: [] }),
        releaseImage,
        releasePreparedInput: () => undefined,
      },
    })
    const imgId = '33333333-3333-4333-8333-333333333333'
    store.setComposerDocument('s-opt', { text: 'Check latency', skills: [] })
    store.updateImages('s-opt', () => [
      {
        id: imgId,
        name: 'trace.png',
        status: 'ready',
        image: {
          id: imgId,
          name: 'trace.png',
          mediaType: 'image/png',
          bytes: 1024,
          width: 100,
          height: 100,
          sha256: 'a'.repeat(64),
        },
      },
    ])

    let notifications = 0
    const unsubscribe = store.subscribe(() => {
      notifications += 1
    })
    try {
      const clientMessageId = '44444444-4444-4444-8444-444444444444'
      const submission = {
        kind: 'message' as const,
        operationId: 'op-opt-1',
        clientMessageId,
        content: 'Check latency',
        composerSnapshot: 'Check latency',
        sourceDocument: store.getDraft('s-opt')!,
        imageIds: [imgId],
        commentIds: [],
        expectedCommentsRevision: 0,
        composerRevision: store.getDraft('s-opt')?.revision ?? 0,
        optimistic: {
          createdAt: '2026-12-24T00:00:00.000Z',
          targetAgentId: 'codex' as const,
          showAgentPlaceholder: true,
        },
      }
      store.setPendingSubmission('s-opt', submission)
      expect(notifications).toBe(1)
      expect(store.getSnapshot().pendingSubmissionsBySession['s-opt']?.clientMessageId).toBe(
        clientMessageId,
      )

      // Marking acknowledgementError emits an immutable update so optimistic mask drops immediately.
      store.setPendingSubmissionError('s-opt', 'op-opt-1', 'Request timed out.')
      expect(notifications).toBe(2)
      expect(store.getSnapshot().pendingSubmissionsBySession['s-opt']?.acknowledgementError).toBe(
        'Request timed out.',
      )

      // Definite rejection deletes pending submission WITHOUT releasing the image still held by the draft!
      store.deletePendingSubmission('s-opt')
      expect(notifications).toBe(3)
      expect(store.getSnapshot().pendingSubmissionsBySession['s-opt']).toBeUndefined()
      expect(store.getDraft('s-opt')?.text).toBe('Check latency')
      expect(store.getDraft('s-opt')?.images?.map((i) => i.id)).toEqual([imgId])
      expect(releaseImage).not.toHaveBeenCalled()
    } finally {
      unsubscribe()
      store.dispose()
    }
  })
})
