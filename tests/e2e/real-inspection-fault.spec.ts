import { expect } from '@playwright/test'

import {
  authMarker,
  closeRealWorkspace,
  launchRealWorkspace,
  readRealConversation,
  restartRealWorkspace,
  sendRealMessage,
  type RealWorkspace,
} from './real-harness.js'
import { test } from './runtime-fixture.js'

test(
  'real silent Retry reads actual evidence without authorizing generation',
  { tag: ['@real', '@real-extended'] },
  async () => {
    test.setTimeout(360_000)
    const ctx = await launchRealWorkspace('real-silent-inspection', {
      transportFault: 'drop-ack-and-block-inspection',
    })
    try {
      await sendRealMessage(
        ctx,
        `Briefly acknowledge ${authMarker('SILENT')}. Do not use tools.`,
        'codex',
      )
      await expect
        .poll(
          async () =>
            (await ctx.fixture.readTransportFacts()).reduce((n, row) => n + row.droppedAcks, 0),
          { timeout: 90_000 },
        )
        .toBe(1)
      await expect(ctx.page.getByRole('combobox', { name: 'Message' })).toBeEnabled({
        timeout: 60_000,
      })
      await expect(
        ctx.page.getByRole('button', { name: 'Check session', exact: true }),
      ).toHaveCount(0)
      await expect(ctx.page.getByRole('button', { name: 'Rebuild…', exact: true })).toHaveCount(0)
      const original = await readRealConversation(ctx)
      expect(await forwarded(ctx)).toBe(1)
      await ctx.fixture.controlTransportFault('release')
      await restartRealWorkspace(ctx)
      expect((await readRealConversation(ctx)).runs.map((run) => run.id)).toEqual(
        original.runs.map((run) => run.id),
      )
      expect(await forwarded(ctx)).toBe(1)
      await test.info().attach('actual-silent-read-traffic', {
        body: JSON.stringify(await ctx.fixture.readTransportFacts()),
        contentType: 'application/json',
      })
    } finally {
      await closeRealWorkspace(ctx)
    }
  },
)

async function forwarded(ctx: RealWorkspace): Promise<number> {
  return (await ctx.fixture.readTransportFacts()).reduce((n, row) => n + row.forwardedTurns, 0)
}
