// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AgentActivity } from '@pact/contracts'

import type { SkillDocumentTarget } from './SkillDocumentPanel'

import { LocaleProvider, useI18n } from '../../i18n/LocaleProvider'
import { AgentActivityList, groupWorkLogActivities, LiveActivityBar } from './AgentActivityList'

function SwitchToZhButton(): React.JSX.Element {
  const { setPreference } = useI18n()
  return (
    <button type="button" onClick={() => void setPreference('zh-Hans')}>
      switch-zh
    </button>
  )
}

afterEach(() => {
  cleanup()
})

const HASH_A = 'a'.repeat(64)
const now = '2026-12-27T00:00:00.000Z'

function makeSkillLoadedActivity(name = 'read-docs'): AgentActivity {
  return {
    id: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    runId: crypto.randomUUID(),
    agentId: 'codex',
    nativeId: `pact-skill:${HASH_A}:${HASH_A}`,
    kind: 'tool',
    toolName: 'pact:skill_loaded',
    title: name,
    detail: JSON.stringify({
      scope: 'project',
      name,
      skillId: HASH_A,
      contentHash: HASH_A,
    }),
    detailRevision: 0,
    status: 'completed',
    sequence: 1,
    segmentOrdinal: 0,
    createdAt: now,
    updatedAt: now,
  }
}

describe('M4a Work Log quiet clickable Loaded skill row (R09)', () => {
  it('never groups pact:skill_loaded into Read/Search tool buckets even when the skill name starts with read/search', () => {
    const readFile: AgentActivity = {
      id: crypto.randomUUID(),
      sessionId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
      agentId: 'codex',
      nativeId: 'read-1',
      kind: 'tool',
      toolName: 'read_file',
      title: 'Read src/app.ts',
      detailRevision: 0,
      status: 'completed',
      sequence: 0,
      segmentOrdinal: 0,
      createdAt: now,
      updatedAt: now,
    }
    const skillActivity = makeSkillLoadedActivity('read-docs')
    const entries = groupWorkLogActivities([readFile, skillActivity])
    expect(entries).toHaveLength(2)
    expect(entries[0]?.kind).toBe('single')
    expect(entries[1]?.kind).toBe('single')
  })

  it('renders localized Loaded skill row in en & zh-Hans, never dumps JSON detail, and opens SkillDocumentPanel on click', () => {
    const onOpenSkillDocument = vi.fn<(skill: SkillDocumentTarget) => void>()
    const activity = makeSkillLoadedActivity('ui-audit')

    render(
      <LocaleProvider>
        <SwitchToZhButton />
        <AgentActivityList
          activities={[activity]}
          active={false}
          defaultExpanded
          onOpenSkillDocument={onOpenSkillDocument}
        />
        <LiveActivityBar
          activities={[activity]}
          expanded
          onToggleExpanded={() => undefined}
          onOpenSkillDocument={onOpenSkillDocument}
        />
      </LocaleProvider>,
    )

    const buttonsEn = screen.getAllByRole('button', { name: 'Loaded skill · ui-audit' })
    expect(buttonsEn).toHaveLength(2)
    expect(screen.queryByText(/contentHash/u)).toBeNull()
    fireEvent.click(buttonsEn[0]!)
    expect(onOpenSkillDocument).toHaveBeenCalledTimes(1)
    expect(onOpenSkillDocument).toHaveBeenCalledWith({
      origin: 'universal',
      id: HASH_A,
      scope: 'project',
      name: 'ui-audit',
      expectedContentHash: HASH_A,
    })
    // Still never dumps raw JSON after click
    expect(screen.queryByText(/contentHash/u)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'switch-zh' }))
    const buttonsZh = screen.getAllByRole('button', { name: '已加载技能 · ui-audit' })
    expect(buttonsZh).toHaveLength(2)
    fireEvent.click(buttonsZh[1]!)
    expect(onOpenSkillDocument).toHaveBeenCalledTimes(2)
  })
})
