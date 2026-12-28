// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { useLayoutEffect, type ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  defaultBuiltInAdvisorRole,
  defaultBuiltInSessionAdvisorRole,
  MAX_ROLE_INSTRUCTIONS_BYTES,
  type AgentModelCatalog,
  type CollaborationSession,
  type DefaultSessionSettingsEditorState,
  type RuntimeAgentId,
  type SessionSettingsEditorState,
  type SupportedUiLocale,
} from '@pact/contracts'

import { LocaleProvider, useI18n } from '../../../i18n/LocaleProvider'
import { DefaultSessionSettingsView } from './DefaultSessionSettingsView'
import {
  applyMarkdownTextareaShortcut,
  LEAD_INSTRUCTIONS_PREVIEW_MAX_BYTES,
  LeadInstructionsMarkdownPreview,
} from './LeadInstructionsMarkdownField'
import { SessionSettingsPanel } from './SessionSettingsPanel'

const checkedAt = '2026-12-23T06:00:00.000Z'

afterEach(() => {
  cleanup()
})

function LocaleSetter({
  locale,
  children,
}: {
  readonly locale: SupportedUiLocale
  readonly children: ReactNode
}): React.JSX.Element {
  const { setPreference } = useI18n()
  useLayoutEffect(() => {
    void setPreference(locale)
  }, [locale, setPreference])
  return <>{children}</>
}

function TestLocaleProvider({
  initialLocale,
  children,
}: {
  readonly initialLocale: SupportedUiLocale
  readonly children: ReactNode
}): React.JSX.Element {
  return (
    <LocaleProvider>
      <LocaleSetter locale={initialLocale}>{children}</LocaleSetter>
    </LocaleProvider>
  )
}

function makeCatalog(agentId: RuntimeAgentId): AgentModelCatalog {
  return {
    agentId,
    status: 'available',
    cliVersion: `${agentId}-1.0.0`,
    models: [
      {
        id: `${agentId}-pro`,
        displayName: `${agentId.toUpperCase()} Pro`,
        supportedEfforts: ['medium', 'high'],
        defaultEffort: 'medium',
      },
    ],
    checkedAt,
  }
}

function makeSessionEditorState(options: {
  instructions?: string
  parentSessionId?: string | null
  leadAgentId?: RuntimeAgentId
}): SessionSettingsEditorState {
  const session: CollaborationSession = {
    id: '11111111-1111-4111-8111-111111111111',
    projectId: '22222222-2222-4222-8222-222222222222',
    title: 'Lead instructions session',
    titleSource: 'user',
    status: 'idle',
    activity: { state: 'idle' },
    hasUnread: false,
    settingsRevision: 1,
    settings: {
      lead: {
        agentId: options.leadAgentId ?? 'codex',
        model: null,
        effort: null,
        speed: 'native',
        capability: 'write',
        instructions: options.instructions ?? '',
      },
      roles: [defaultBuiltInSessionAdvisorRole('claude')],
    },
    ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
    createdAt: checkedAt,
    updatedAt: checkedAt,
  }
  return {
    session,
    modelCatalogs: {
      claude: makeCatalog('claude'),
      codex: makeCatalog('codex'),
      agy: makeCatalog('agy'),
    },
    leadSwitchBlockReason: null,
    effectiveDefaultPermissionMode: 'ask',
  }
}

describe('Lead Agent Markdown instructions UI & ergonomics (R13, R16, R23–R28)', () => {
  it('guards IME composition and implements Markdown list continuation, scoped Tab indent, and Cmd/Ctrl+B/I/E toggle (R23, R24, R25)', () => {
    // R23: IME composition must never trigger list continuation
    expect(
      applyMarkdownTextareaShortcut({
        value: '- hello',
        selectionStart: 7,
        selectionEnd: 7,
        key: 'Enter',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: true,
      }),
    ).toBeNull()

    // R24: Unordered, ordered (auto-increment), and task list continuation + empty-item exit
    expect(
      applyMarkdownTextareaShortcut({
        value: '- First rule',
        selectionStart: 12,
        selectionEnd: 12,
        key: 'Enter',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
      }),
    ).toEqual({ value: '- First rule\n- ', selectionStart: 15, selectionEnd: 15 })

    expect(
      applyMarkdownTextareaShortcut({
        value: '1. Step one',
        selectionStart: 11,
        selectionEnd: 11,
        key: 'Enter',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
      }),
    ).toEqual({ value: '1. Step one\n2. ', selectionStart: 15, selectionEnd: 15 })

    expect(
      applyMarkdownTextareaShortcut({
        value: '- [x] Done item',
        selectionStart: 15,
        selectionEnd: 15,
        key: 'Enter',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
      }),
    ).toEqual({ value: '- [x] Done item\n- [ ] ', selectionStart: 22, selectionEnd: 22 })

    // Empty list item exits list
    expect(
      applyMarkdownTextareaShortcut({
        value: '- First\n- ',
        selectionStart: 10,
        selectionEnd: 10,
        key: 'Enter',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
      }),
    ).toEqual({ value: '- First\n', selectionStart: 8, selectionEnd: 8 })

    // Tab on plain single-line prose returns null (no keyboard focus trap!)
    expect(
      applyMarkdownTextareaShortcut({
        value: 'Plain paragraph',
        selectionStart: 5,
        selectionEnd: 5,
        key: 'Tab',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
      }),
    ).toBeNull()

    // Tab & Shift+Tab on list line indent / outdent by 2 spaces
    const indented = applyMarkdownTextareaShortcut({
      value: '- Nested item',
      selectionStart: 4,
      selectionEnd: 4,
      key: 'Tab',
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      isComposing: false,
    })
    expect(indented).toEqual({ value: '  - Nested item', selectionStart: 6, selectionEnd: 6 })
    expect(
      applyMarkdownTextareaShortcut({
        value: indented!.value,
        selectionStart: indented!.selectionStart,
        selectionEnd: indented!.selectionEnd,
        key: 'Tab',
        shiftKey: true,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
      }),
    ).toEqual({ value: '- Nested item', selectionStart: 4, selectionEnd: 4 })

    // Leading newline with selectionStart === 0 must never duplicate content on Tab
    expect(
      applyMarkdownTextareaShortcut({
        value: '\nfoo',
        selectionStart: 0,
        selectionEnd: 1,
        key: 'Tab',
        shiftKey: false,
        metaKey: false,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
      }),
    ).toEqual({ value: '  \nfoo', selectionStart: 2, selectionEnd: 3 })

    // R25: Cmd/Ctrl + B/I/E wrap & toggle-unwrap without corrupting **bold** on Cmd+I
    const bolded = applyMarkdownTextareaShortcut({
      value: 'hello world',
      selectionStart: 6,
      selectionEnd: 11,
      key: 'b',
      shiftKey: false,
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      isComposing: false,
    })
    expect(bolded).toEqual({ value: 'hello **world**', selectionStart: 8, selectionEnd: 13 })

    // Pressing Cmd+I inside **world** wraps into ***world*** rather than stripping half of **
    const boldItalic = applyMarkdownTextareaShortcut({
      value: bolded!.value,
      selectionStart: bolded!.selectionStart,
      selectionEnd: bolded!.selectionEnd,
      key: 'i',
      shiftKey: false,
      metaKey: true,
      ctrlKey: false,
      altKey: false,
      isComposing: false,
    })
    expect(boldItalic).toEqual({
      value: 'hello ***world***',
      selectionStart: 9,
      selectionEnd: 14,
    })

    // Unwrapping bold returns original string
    expect(
      applyMarkdownTextareaShortcut({
        value: bolded!.value,
        selectionStart: bolded!.selectionStart,
        selectionEnd: bolded!.selectionEnd,
        key: 'b',
        shiftKey: false,
        metaKey: true,
        ctrlKey: false,
        altKey: false,
        isComposing: false,
      }),
    ).toEqual({ value: 'hello world', selectionStart: 6, selectionEnd: 11 })

    // Inline code with Ctrl+E
    expect(
      applyMarkdownTextareaShortcut({
        value: 'run pnpm check',
        selectionStart: 4,
        selectionEnd: 14,
        key: 'e',
        shiftKey: false,
        metaKey: false,
        ctrlKey: true,
        altKey: false,
        isComposing: false,
      }),
    ).toEqual({ value: 'run `pnpm check`', selectionStart: 5, selectionEnd: 15 })
  })

  it('enforces safe bounded Markdown preview without raw HTML, remote img fetches, or unsafe link schemes (R26, R27)', () => {
    const maliciousMd = [
      '### Heading',
      '- Use `pnpm check`',
      '<script>window.__pwned = true</script>',
      '![remote pixel](https://attacker.invalid/track.png)',
      '[bad js](javascript:alert(1))',
      '[bad data](data:text/html,<svg/onload=alert(1)>)',
      '[safe docs](https://example.com/guide)',
    ].join('\n')

    const { container } = render(
      <TestLocaleProvider initialLocale="en">
        <LeadInstructionsMarkdownPreview
          testAttr="preview"
          content={maliciousMd}
          contentBytes={new TextEncoder().encode(maliciousMd).byteLength}
        />
      </TestLocaleProvider>,
    )

    expect(container.querySelector('h3')?.textContent).toBe('Heading')
    expect(container.querySelector('code')?.textContent).toBe('pnpm check')
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('[image: remote pixel]')
    const links = [...container.querySelectorAll('a')]
    expect(links).toHaveLength(1)
    expect(links[0]?.getAttribute('href')).toBe('https://example.com/guide')
    expect(links[0]?.getAttribute('rel')).toBe('noreferrer')
    expect(links[0]?.getAttribute('target')).toBe('_blank')

    // Over 32 KiB falls back to plain source without crashing
    cleanup()
    const huge = 'a'.repeat(LEAD_INSTRUCTIONS_PREVIEW_MAX_BYTES + 128)
    render(
      <TestLocaleProvider initialLocale="en">
        <LeadInstructionsMarkdownPreview
          testAttr="preview"
          content={huge}
          contentBytes={huge.length}
        />
      </TestLocaleProvider>,
    )
    expect(
      screen.getByText('Instructions exceed the preview limit; showing plain source.'),
    ).toBeTruthy()
  })

  it('supports inline Write/Preview, full-height subview Clear -> Save(""), CLI switch preservation, over-16-KiB blocking, and Side Chat read-only Markdown in en & zh-Hans (R13, R16, R27, R28)', () => {
    const onSave = vi.fn<(...args: unknown[]) => void>()
    render(
      <TestLocaleProvider initialLocale="zh-Hans">
        <SessionSettingsPanel
          editorState={makeSessionEditorState({
            instructions: '### 规范\n- 优先委派 `@advisor`',
          })}
          loading={false}
          saving={false}
          onClose={vi.fn<() => void>()}
          onRetry={vi.fn<() => void>()}
          onSave={onSave}
        />
      </TestLocaleProvider>,
    )

    // Switch to Preview inline and verify rendered heading + inline code
    fireEvent.click(screen.getByRole('button', { name: '预览' }))
    expect(screen.getByRole('heading', { name: '规范', level: 3 })).toBeTruthy()

    // Open full-height subview, click Clear -> resets to Write mode, click Done, then Save -> sends explicit ""
    fireEvent.click(screen.getByRole('button', { name: '在完整面板中编辑指令' }))
    fireEvent.click(screen.getByRole('button', { name: '清空' }))
    fireEvent.click(screen.getByRole('button', { name: '完成' }))
    const saveBtn = screen.getByRole('button', { name: '保存修改' })
    expect(saveBtn.hasAttribute('disabled')).toBe(false)
    fireEvent.click(saveBtn)
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({
        lead: expect.objectContaining({ instructions: '' }),
      }),
    )

    // Over 16 KiB disables Save and displays alert
    const textarea = screen.getByRole('textbox', { name: '指令（Markdown）' })
    fireEvent.change(textarea, {
      target: { value: '中'.repeat(Math.ceil((MAX_ROLE_INSTRUCTIONS_BYTES + 30) / 3)) },
    })
    expect(screen.getByRole('alert').textContent).toContain('16 KiB')
    expect(screen.getByRole('button', { name: '保存修改' }).hasAttribute('disabled')).toBe(true)

    // Switching Lead CLI preserves valid instructions draft (R13)
    fireEvent.change(textarea, { target: { value: '### Keep me' } })
    fireEvent.change(screen.getByRole('combobox', { name: '主 Agent CLI' }), {
      target: { value: 'claude' },
    })
    expect(
      screen.getByRole<HTMLTextAreaElement>('textbox', { name: '指令（Markdown）' }).value,
    ).toBe('### Keep me')

    // Locked Side Chat renders formatted Markdown when non-empty and omits field when empty (R16, R28)
    cleanup()
    const { container: nonEmptySide } = render(
      <TestLocaleProvider initialLocale="en">
        <SessionSettingsPanel
          editorState={makeSessionEditorState({
            instructions: '### Inherited\n- Read only `code`',
            parentSessionId: '33333333-3333-4333-8333-333333333333',
          })}
          loading={false}
          saving={false}
          onClose={vi.fn<() => void>()}
          onRetry={vi.fn<() => void>()}
          onSave={vi.fn<() => void>()}
        />
      </TestLocaleProvider>,
    )
    expect(nonEmptySide.querySelector('[data-pact-lead-instructions-readonly]')).not.toBeNull()
    expect(nonEmptySide.querySelector('h3')?.textContent).toBe('Inherited')
    expect(nonEmptySide.querySelector('textarea')).toBeNull()

    cleanup()
    const { container: emptySide } = render(
      <TestLocaleProvider initialLocale="en">
        <SessionSettingsPanel
          editorState={makeSessionEditorState({
            instructions: '',
            parentSessionId: '33333333-3333-4333-8333-333333333333',
          })}
          loading={false}
          saving={false}
          onClose={vi.fn<() => void>()}
          onRetry={vi.fn<() => void>()}
          onSave={vi.fn<() => void>()}
        />
      </TestLocaleProvider>,
    )
    expect(emptySide.querySelector('[data-pact-lead-instructions-readonly]')).toBeNull()
    expect(screen.queryByText('Instructions (Markdown)')).toBeNull()

    // App DefaultSessionSettingsView trims and emits explicit "" when cleared
    cleanup()
    const onSaveDefaults = vi.fn<(...args: unknown[]) => void>()
    const defaultEditorState: DefaultSessionSettingsEditorState = {
      current: {
        settings: {
          lead: { agentId: 'codex', model: null, effort: null, instructions: '### Old' },
          roles: [defaultBuiltInAdvisorRole('claude')],
          permissionMode: 'ask',
        },
        updatedAt: checkedAt,
      },
      modelCatalogs: {
        claude: makeCatalog('claude'),
        codex: makeCatalog('codex'),
        agy: makeCatalog('agy'),
      },
    }
    render(
      <TestLocaleProvider initialLocale="en">
        <DefaultSessionSettingsView
          editorState={defaultEditorState}
          loading={false}
          saving={false}
          firstUse={false}
          onRetry={vi.fn<() => void>()}
          onSave={onSaveDefaults}
        />
      </TestLocaleProvider>,
    )
    fireEvent.change(screen.getByRole('textbox', { name: 'Instructions (Markdown)' }), {
      target: { value: '   ' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save defaults' }))
    expect(onSaveDefaults).toHaveBeenCalledWith(
      expect.objectContaining({
        lead: expect.objectContaining({ instructions: '' }),
      }),
    )
  })
})
