import type { SelectHTMLAttributes } from 'react'

import { ChevronDown } from 'lucide-react'

import type { AgentModelOption } from '@pact/contracts'

/**
 * Hides redundant pre-expanded `<family>-<effort>` variants (whose `supportedEfforts` is empty)
 * when a family model in the same catalog already covers them via `supportedEfforts`, while
 * preserving the currently saved selection so legacy sessions never look unavailable.
 */
export function visibleModelOptions(
  models: readonly AgentModelOption[],
  selectedModelId: string | null,
): AgentModelOption[] {
  const coveredVariantIds = new Set<string>()
  for (const model of models) {
    for (const effort of model.supportedEfforts) {
      coveredVariantIds.add(`${model.id}-${effort}`)
    }
  }
  return models.filter(
    (model) =>
      model.id === selectedModelId ||
      model.supportedEfforts.length > 0 ||
      !coveredVariantIds.has(model.id),
  )
}

type SettingsSelectSize = 'sm' | 'md'

type SettingsSelectProps = Omit<SelectHTMLAttributes<HTMLSelectElement>, 'className' | 'size'> & {
  readonly size?: SettingsSelectSize | undefined
  readonly inline?: boolean | undefined
  readonly contentWidth?: boolean | undefined
}

export function SettingsSelect({
  children,
  disabled,
  size = 'md',
  inline = false,
  contentWidth = false,
  ...props
}: SettingsSelectProps): React.JSX.Element {
  const isSm = size === 'sm'
  const wrapperClass = isSm
    ? `relative ${inline ? '' : 'mt-1 '}${contentWidth ? 'inline-block max-w-full' : 'block min-w-0'}`
    : `relative ${inline ? '' : 'mt-1 '}${contentWidth ? 'inline-block min-w-[116px] max-w-[210px]' : 'block min-w-0'}`
  const selectClass = isSm
    ? `block h-6 ${contentWidth ? 'w-auto min-w-full max-w-full' : 'w-full'} cursor-pointer appearance-none truncate rounded-[6px] border border-border/80 bg-surface-muted/80 py-0 pl-2 pr-5 text-[11.5px] leading-[1.35] font-medium text-primary outline-none transition-colors hover:border-border-strong hover:bg-surface-raised focus:border-focus focus:bg-surface-raised focus:ring-2 focus:ring-accent-soft focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-transparent disabled:cursor-not-allowed disabled:border-border/60 disabled:bg-surface-muted/60 disabled:text-tertiary disabled:opacity-75`
    : `block h-7 ${contentWidth ? 'w-auto min-w-full max-w-full' : 'w-full'} cursor-pointer appearance-none truncate rounded-[7px] border border-border bg-surface-raised py-0 pl-2 pr-6 text-caption text-primary outline-none transition-colors hover:border-border-strong focus:border-focus focus:ring-2 focus:ring-accent-soft focus-visible:outline-solid focus-visible:outline-2 focus-visible:outline-transparent disabled:cursor-not-allowed disabled:hover:border-border disabled:bg-surface-muted disabled:text-tertiary disabled:opacity-70`
  const chevronClass = isSm
    ? `pointer-events-none absolute right-1.5 top-1/2 size-3 -translate-y-1/2 text-tertiary ${disabled ? 'opacity-45' : ''}`
    : `pointer-events-none absolute right-2 top-1/2 size-3 -translate-y-1/2 text-secondary ${disabled ? 'opacity-45' : ''}`

  return (
    <span className={wrapperClass}>
      <select {...props} disabled={disabled} className={selectClass}>
        {children}
      </select>
      <ChevronDown aria-hidden="true" className={chevronClass} strokeWidth={1.8} />
    </span>
  )
}
