import { describe, expect, it } from 'vitest'

import { projectSessionTitle } from './session-projection.js'

describe('Session title projection', () => {
  it('hides an Agent title derived from the internal Pact Prompt envelope and emits paired placeholder kind', () => {
    expect(
      projectSessionTitle('{"version":"pact-agent-prompt-v1","sessionId":"session-1"}', 'agent'),
    ).toEqual({
      title: 'New session',
      titleSource: 'placeholder',
      titlePlaceholderKind: 'session',
    })

    expect(
      projectSessionTitle(
        '{"version":"pact-agent-prompt-v1","sessionId":"side-1"}',
        'agent',
        'side_chat',
      ),
    ).toEqual({
      title: 'New side chat',
      titleSource: 'placeholder',
      titlePlaceholderKind: 'side_chat',
    })
  })

  it('emits titlePlaceholderKind only for paired canonical placeholder titles and never for user-renamed literals', () => {
    expect(projectSessionTitle('New session', 'placeholder', 'session')).toEqual({
      title: 'New session',
      titleSource: 'placeholder',
      titlePlaceholderKind: 'session',
    })
    expect(projectSessionTitle('New side chat', 'placeholder', 'side_chat')).toEqual({
      title: 'New side chat',
      titleSource: 'placeholder',
      titlePlaceholderKind: 'side_chat',
    })
    // User-renamed literal defaults stay verbatim without placeholder provenance.
    expect(projectSessionTitle('New session', 'user', 'session')).toEqual({
      title: 'New session',
      titleSource: 'user',
    })
    expect(projectSessionTitle('New side chat', 'user', 'side_chat')).toEqual({
      title: 'New side chat',
      titleSource: 'user',
    })
    // Non-default title with placeholder source never falsely claims canonical placeholder kind.
    expect(projectSessionTitle('Custom draft', 'placeholder', 'session')).toEqual({
      title: 'Custom draft',
      titleSource: 'placeholder',
    })
  })

  it('preserves user titles even when they quote the envelope marker', () => {
    const title = 'Why is "version":"pact-agent-prompt-v1" visible?'

    expect(projectSessionTitle(title, 'user')).toEqual({ title, titleSource: 'user' })
  })
})
