import type React from 'react'

import { Quote, Sparkles, X } from 'lucide-react'

import { useI18n } from '../../i18n/LocaleProvider'

export interface ComposerQuoteChip {
  readonly messageId: string
  readonly quote: string
}

export interface ComposerCleanBriefStripProps {
  readonly roleSlug?: string | undefined
  readonly parallelRoleSlugs?: readonly string[] | undefined
  readonly showCleanBriefToggle?: boolean | undefined
  readonly enabled: boolean
  readonly disabled?: boolean | undefined
  readonly onToggle: () => void
  readonly quoteChip?: ComposerQuoteChip | undefined
  readonly onRemoveQuoteChip?: (() => void) | undefined
}

export function ComposerQuoteChipBar({
  quoteChip,
  disabled = false,
  onRemoveQuoteChip,
}: {
  readonly quoteChip?: ComposerQuoteChip | undefined
  readonly disabled?: boolean | undefined
  readonly onRemoveQuoteChip?: (() => void) | undefined
}): React.JSX.Element | null {
  const { t } = useI18n()
  const collapsedQuote = quoteChip?.quote.replace(/\s+/gu, ' ').trim()
  if (!quoteChip || !collapsedQuote) return null
  return (
    <div className="flex min-w-0 items-center px-2 pt-0.5 text-caption">
      <span
        data-pact-quote-chip
        className="inline-flex max-w-full items-center gap-1.5 rounded-pill border border-border bg-surface-muted/80 px-2.5 py-0.5 text-[11.5px] text-secondary"
        title={quoteChip.quote}
      >
        <Quote aria-hidden="true" className="size-3 shrink-0 text-tertiary" strokeWidth={1.8} />
        <span className="min-w-0 truncate text-primary">
          “{collapsedQuote.length > 96 ? `${collapsedQuote.slice(0, 95)}…` : collapsedQuote}”
        </span>
        {onRemoveQuoteChip ? (
          <button
            type="button"
            disabled={disabled}
            aria-label={t('conversation.context_mode.quote_chip_remove_aria')}
            onClick={onRemoveQuoteChip}
            className="grid size-4 shrink-0 cursor-pointer place-items-center rounded-full text-tertiary hover:bg-surface hover:text-primary focus-visible:outline-2 focus-visible:outline-focus disabled:opacity-45"
          >
            <X aria-hidden="true" className="size-3" strokeWidth={2} />
          </button>
        ) : null}
      </span>
    </div>
  )
}

/**
 * Compact per-message strip shown directly above the composer box for read-only `@role`
 * (single or parallel multi-`@`). Auto-resets after send or when removing the `@role`.
 */
export function ComposerCleanBriefStrip({
  roleSlug,
  parallelRoleSlugs,
  showCleanBriefToggle = Boolean(roleSlug),
  enabled,
  disabled = false,
  onToggle,
  quoteChip,
  onRemoveQuoteChip,
}: ComposerCleanBriefStripProps): React.JSX.Element | null {
  const { t } = useI18n()
  const isParallel = Boolean(parallelRoleSlugs && parallelRoleSlugs.length >= 2)
  const effectiveRoleSlug = roleSlug ?? parallelRoleSlugs?.[0]
  const showToggle = Boolean(showCleanBriefToggle && effectiveRoleSlug)
  const collapsedQuote = quoteChip?.quote.replace(/\s+/gu, ' ').trim()

  if (!quoteChip && !showToggle && !isParallel) return null

  const formattedParallelRoles = parallelRoleSlugs?.map((slug) => `@${slug}`).join(' ') ?? ''

  return (
    <div
      data-pact-clean-brief-strip
      className="flex min-w-0 flex-col gap-1.5 rounded-xl border border-border bg-surface-raised px-2.5 py-1.5 text-caption"
    >
      {quoteChip && collapsedQuote ? (
        <ComposerQuoteChipBar
          quoteChip={quoteChip}
          disabled={disabled}
          onRemoveQuoteChip={onRemoveQuoteChip}
        />
      ) : null}

      {showToggle || isParallel ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {showToggle && effectiveRoleSlug ? (
            <button
              type="button"
              data-pact-clean-brief-toggle
              data-pact-clean-brief-active={enabled ? 'true' : 'false'}
              aria-pressed={enabled}
              aria-label={t('conversation.context_mode.toggle_aria')}
              disabled={disabled}
              onClick={onToggle}
              className={`pact-pressable inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-pill border px-2 text-[11.5px] leading-none transition-colors focus-visible:outline-2 focus-visible:outline-focus disabled:cursor-default disabled:opacity-45 ${
                enabled
                  ? 'border-focus/40 bg-accent-soft font-medium text-focus'
                  : 'border-border bg-surface-muted/70 text-secondary hover:border-border-strong hover:text-primary'
              }`}
            >
              <Sparkles aria-hidden="true" className="size-3 shrink-0" strokeWidth={1.85} />
              <span>
                {enabled
                  ? t('conversation.context_mode.clean_on')
                  : t('conversation.context_mode.clean_off')}
              </span>
            </button>
          ) : null}
          <span className="min-w-0 truncate text-[11.5px] text-tertiary">
            {isParallel
              ? t('conversation.context_mode.parallel_hint', { roles: formattedParallelRoles })
              : enabled && effectiveRoleSlug
                ? t('conversation.context_mode.clean_on_note', { role: effectiveRoleSlug })
                : t('conversation.context_mode.clean_off_note')}
          </span>
        </div>
      ) : null}
    </div>
  )
}
