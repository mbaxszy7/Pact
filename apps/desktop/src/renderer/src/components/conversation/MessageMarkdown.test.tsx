// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { markdownVisibleProjection } from '../../../../shared/message-anchor-text'
import { selectedTextRange } from './message-selection'
import { MessageMarkdown, type ProjectFileTarget } from './MessageMarkdown'

afterEach(cleanup)

describe('MessageMarkdown Pact badges', () => {
  it.each(['plan', 'review', 'build'])(
    'decorates /%s while preserving original text and comment coordinates',
    (command) => {
      const content = `/${command} Inspect this change.`
      const { container, rerender } = render(
        <MessageMarkdown content={content} skills={[]} onOpenProjectFile={() => undefined} />,
      )
      const badge = screen.getByTitle(`Pact · ${command}`)
      expect(badge.textContent).toBe(`/${command}`)
      const range = document.createRange()
      range.selectNodeContents(badge)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      expect(selectedTextRange(container, selection)).toEqual({
        startOffset: 0,
        endOffset: 1 + command.length,
        quote: `/${command}`,
      })
      expect(
        [...container.querySelectorAll('[data-pact-projection-start]')]
          .map((span) => span.textContent)
          .join(''),
      ).toBe(markdownVisibleProjection(content))

      rerender(
        <MessageMarkdown content={content} skills={[]} onOpenProjectFile={() => undefined} />,
      )
      expect(screen.getByTitle(`Pact · ${command}`)).toBe(badge)
      expect(selection.toString()).toBe(`/${command}`)
      selection.removeAllRanges()
    },
  )

  it('decorates a completed command without trailing whitespace and uppercase historical /BUILD', () => {
    const { rerender } = render(
      <MessageMarkdown content="/review" skills={[]} onOpenProjectFile={() => undefined} />,
    )
    expect(screen.getByTitle('Pact · review').textContent).toBe('/review')
    rerender(
      <MessageMarkdown
        content="/BUILD Ship legacy task"
        skills={[]}
        onOpenProjectFile={() => undefined}
      />,
    )
    expect(screen.getByTitle('Pact · build').textContent).toBe('/BUILD')
  })

  it.each([
    'Use /plan in a message.',
    '`/plan` example',
    '```text\n/plan\n```',
    '> /plan quoted',
    '/plan /review conflicting commands',
    '@all /plan conflicting route',
    '@codex /plan retired agent prefix',
  ])('does not decorate ordinary Markdown or invalid prefixes: %s', (content) => {
    const { container } = render(
      <MessageMarkdown content={content} skills={[]} onOpenProjectFile={() => undefined} />,
    )
    expect(container.querySelector('[data-pact-command]')).toBeNull()
  })

  it('keeps assistant content and same-named native Skills distinct from Pact commands', () => {
    const content = '/plan inspect'
    const { container, rerender } = render(
      <MessageMarkdown content={content} onOpenProjectFile={() => undefined} />,
    )
    expect(container.querySelector('[data-pact-command]')).toBeNull()
    rerender(
      <MessageMarkdown
        content={content}
        skills={[{ id: 'a'.repeat(64), agentId: 'codex', name: 'plan', start: 0, end: 5 }]}
        onOpenProjectFile={() => undefined}
      />,
    )
    expect(screen.getByTitle('Skill · plan').textContent).toBe('/plan')
    expect(container.querySelector('[data-pact-command]')).toBeNull()
  })
})

describe('MessageMarkdown anchor projection', () => {
  it('keeps completed text stable across parent updates and renders changed content', () => {
    const onOpenProjectFile = vi.fn<(target: ProjectFileTarget) => void>()
    const onCreateComment = vi.fn<(selection: unknown) => void>()
    const view = (content: string) => (
      <MessageMarkdown
        content={content}
        messageId="message-1"
        onOpenProjectFile={onOpenProjectFile}
        onCreateComment={onCreateComment}
      />
    )
    const { container, rerender } = render(view('Completed answer'))
    const originalText = container.querySelector('[data-pact-projection-start]')!.firstChild

    rerender(view('Completed answer'))
    expect(container.querySelector('[data-pact-projection-start]')!.firstChild).toBe(originalText)

    rerender(view('Updated answer'))
    expect(container.querySelector('[data-pact-projection-start]')!.textContent).toBe(
      'Updated answer',
    )
  })

  it('keeps completed text nodes and Selection stable when a navigation callback changes', () => {
    const first = vi.fn<(target: ProjectFileTarget) => void>()
    const latest = vi.fn<(target: ProjectFileTarget) => void>()
    const content = 'Selected text [source](src/index.ts)'
    const { container, rerender } = render(
      <MessageMarkdown content={content} onOpenProjectFile={first} />,
    )
    const text = container.querySelector('[data-pact-projection-start]')!.firstChild!
    const range = document.createRange()
    range.selectNodeContents(text)
    globalThis.getSelection()?.removeAllRanges()
    globalThis.getSelection()?.addRange(range)
    rerender(<MessageMarkdown content={content} onOpenProjectFile={latest} />)
    expect(container.querySelector('[data-pact-projection-start]')!.firstChild).toBe(text)
    expect(globalThis.getSelection()?.toString()).toBe('Selected text ')
    fireEvent.click(screen.getByRole('button', { name: 'source' }))
    expect(latest).toHaveBeenCalledOnce()
    expect(first).not.toHaveBeenCalled()
  })
  it.each([
    '<span>hidden</span>\n\nVisible',
    '| Name | Value |\n| --- | --- |\n| one | two |',
    'Use `value_name`.\n\n```ts\nconst answer = 42\n```',
    'Fish &amp; chips 😀',
  ])('matches the durable markdown-visible-v2 projection for %s', (markdown) => {
    const { container } = render(
      <MessageMarkdown content={markdown} onOpenProjectFile={() => undefined} />,
    )
    const rendererProjection = [
      ...container.querySelectorAll<HTMLElement>('[data-pact-projection-start]'),
    ]
      .map((span) => span.textContent)
      .join('')

    expect(rendererProjection).toBe(markdownVisibleProjection(markdown))
  })

  it('closes the Add comment bubble when pointer interaction starts outside it', () => {
    const onCreateComment = vi.fn<(selection: unknown) => void>()
    const { container } = render(
      <MessageMarkdown
        content="Selectable text"
        messageId="message-1"
        onCreateComment={onCreateComment}
        onOpenProjectFile={() => undefined}
      />,
    )
    const host = container.firstElementChild
    const span = container.querySelector<HTMLElement>('[data-pact-projection-start]')
    const text = span?.firstChild
    if (!(host instanceof HTMLElement) || !(text instanceof Text)) {
      throw new Error('Message fixture did not render its projection.')
    }
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 400 })
    fireEvent.mouseDown(host)
    const range = document.createRange()
    range.setStart(text, 0)
    range.setEnd(text, 10)
    installRangeGeometry(range)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    fireEvent.mouseUp(host)
    expect(screen.getByRole('button', { name: 'Comment on selected text' })).not.toBeNull()

    fireEvent.pointerDown(document.body)

    expect(screen.queryByRole('button', { name: 'Comment on selected text' })).toBeNull()
  })

  it('captures a complete Message selection when the mouse is released outside the Message', () => {
    const { container } = render(
      <MessageMarkdown
        content="Complete message selection"
        messageId="message-1"
        onCreateComment={() => undefined}
        onOpenProjectFile={() => undefined}
      />,
    )
    const host = container.firstElementChild
    const content = container.querySelector<HTMLElement>('[data-pact-message-content]')
    if (!(host instanceof HTMLElement) || !content) {
      throw new Error('Message fixture did not render its content.')
    }
    Object.defineProperty(host, 'clientWidth', { configurable: true, value: 400 })
    fireEvent.mouseDown(host)
    const range = document.createRange()
    range.selectNodeContents(content)
    installRangeGeometry(range)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    fireEvent.mouseUp(document.body)

    expect(screen.getByRole('button', { name: 'Comment on selected text' })).not.toBeNull()
  })
})

describe('MessageMarkdown local file navigation', () => {
  it.each([
    ['file:///C:/project/source.ts#L3-L5', 'file:///C:/project/source.ts', 3, 5],
    ['FILE:///C:/project/source.ts#L3', 'FILE:///C:/project/source.ts', 3, 3],
    ['/C:/project/source.ts#L3-L5', '/C:/project/source.ts', 3, 5],
    ['C:/project/source.ts:3', 'C:/project/source.ts', 3, 3],
    [
      'file:///Users/person/My%20Project/source.ts#L3-L5',
      'file:///Users/person/My%20Project/source.ts',
      3,
      5,
    ],
    [
      'file:///Users/person/project/a%23b%25.ts#L3',
      'file:///Users/person/project/a%23b%25.ts',
      3,
      3,
    ],
    ['file://localhost/C:/project/source.ts#L3', 'file://localhost/C:/project/source.ts', 3, 3],
    ['src/a%20%23%25.ts#L3', 'src/a #%.ts', 3, 3],
    ['src/a%2520.ts#L3', 'src/a%20.ts', 3, 3],
    ['src/a%3A42#L3', 'src/a:42', 3, 3],
    ['src/source.ts#L3-L5', 'src/source.ts', 3, 5],
  ])('opens %s without losing the filename or line range', (href, path, lineStart, lineEnd) => {
    const onOpenProjectFile = vi.fn<(target: ProjectFileTarget) => void>()
    render(
      <MessageMarkdown content={`[Source](<${href}>)`} onOpenProjectFile={onOpenProjectFile} />,
    )

    fireEvent.click(screen.getByRole('button', { name: /^Source$/u }))

    expect(onOpenProjectFile).toHaveBeenCalledExactlyOnceWith({ path, lineStart, lineEnd })
  })
})

describe('MessageMarkdown code surfaces and typography', () => {
  it('applies distinct semantic code tokens, stacked line-height spacing, and pre > code reset', () => {
    const content = [
      'Inline `alphaToken` in a paragraph.',
      '',
      '- List `betaToken` entry.',
      '',
      '```',
      'bare_fenced_line()',
      '```',
      '',
      '```ts',
      'const typed = 1',
      '```',
      '',
      '| Col A | Col B |',
      '| --- | --- |',
      '| `cell` | ok |',
    ].join('\n')

    const { container } = render(
      <MessageMarkdown content={content} onOpenProjectFile={() => undefined} />,
    )

    const paragraph = container.querySelector('p')
    expect(paragraph?.className).toContain('leading-[1.66]')
    expect(paragraph?.className).toContain('dark:leading-[1.7]')
    const listItem = container.querySelector('li')
    expect(listItem?.className).toContain('leading-[1.64]')
    expect(listItem?.className).toContain('dark:leading-[1.68]')

    const inlineCode = Array.from(container.querySelectorAll('code')).find(
      (node) => !node.closest('pre') && node.textContent === 'alphaToken',
    )
    expect(inlineCode).toBeDefined()
    expect(inlineCode?.className).toContain('bg-code-surface')
    expect(inlineCode?.className).toContain('text-code-foreground')
    expect(inlineCode?.className).toContain('ring-code-border')
    expect(inlineCode?.className).toContain('rounded-[5px]')
    expect(inlineCode?.className).toContain('box-decoration-clone')
    expect(inlineCode?.className).not.toContain('bg-surface-raised')

    const pres = Array.from(container.querySelectorAll('pre'))
    expect(pres).toHaveLength(2)
    for (const pre of pres) {
      expect(pre.parentElement?.className).toContain('bg-code-block-surface')
      expect(pre.parentElement?.className).toContain('border-code-border')
      expect(pre.className).toContain('[&>code]:bg-transparent')
      expect(pre.className).toContain('[&>code]:p-0')
      expect(pre.className).toContain('[&>code]:ring-0')
      expect(pre.className).toContain('[&>code]:text-[1em]')
    }
    expect(pres[1]?.querySelector('code')?.className).toContain('language-ts')

    const th = container.querySelector('th')
    expect(th?.className).toContain('bg-code-surface')
  })
})

describe('MessageMarkdown workspace file mention pills', () => {
  it('decorates workspace file mentions with exact projection offsets while skipping inline code and non-files', () => {
    const onOpenProjectFile = vi.fn<(target: ProjectFileTarget) => void>()
    const content =
      'Check @src/auth/token-store.ts, @./Makefile., @.gitignore, `@src/code.ts`, and @pact/contracts.'
    const { container } = render(
      <MessageMarkdown content={content} onOpenProjectFile={onOpenProjectFile} />,
    )

    const tokenStoreButton = container.querySelector<HTMLButtonElement>(
      'button[title="src/auth/token-store.ts"]',
    )
    const makefileButton = container.querySelector<HTMLButtonElement>('button[title="Makefile"]')
    const gitignoreButton = container.querySelector<HTMLButtonElement>('button[title=".gitignore"]')
    expect(tokenStoreButton?.querySelector('span:last-child')?.textContent).toBe('token-store.ts')
    expect(makefileButton?.querySelector('span:last-child')?.textContent).toBe('Makefile')
    expect(gitignoreButton?.querySelector('span:last-child')?.textContent).toBe('.gitignore')

    expect(container.querySelector('button[title="src/code.ts"]')).toBeNull()
    expect(container.querySelector('button[title="pact/contracts"]')).toBeNull()

    fireEvent.click(tokenStoreButton!)
    fireEvent.click(makefileButton!)
    fireEvent.click(gitignoreButton!)
    expect(onOpenProjectFile.mock.calls).toEqual([
      [{ path: 'src/auth/token-store.ts' }],
      [{ path: 'Makefile' }],
      [{ path: '.gitignore' }],
    ])

    const spans = [...container.querySelectorAll<HTMLElement>('[data-pact-projection-start]')]
    expect(spans.map((span) => span.textContent).join('')).toBe(markdownVisibleProjection(content))
    for (const span of spans) {
      const start = Number(span.dataset.pactProjectionStart)
      const end = Number(span.dataset.pactProjectionEnd)
      expect(end - start).toBe((span.textContent ?? '').length)
    }
  })
})

function installRangeGeometry(range: Range): void {
  Object.defineProperties(range, {
    getClientRects: {
      configurable: true,
      value: () => [{ left: 40, top: 40, right: 140, bottom: 60, width: 100, height: 20 }],
    },
    getBoundingClientRect: {
      configurable: true,
      value: () => ({ left: 40, top: 40, right: 140, bottom: 60, width: 100, height: 20 }),
    },
  })
}
