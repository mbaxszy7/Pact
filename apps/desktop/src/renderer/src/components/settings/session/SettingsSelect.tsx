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

type SettingsSelectProps = Omit<SelectHTMLAttributes<HTMLSelectElement>, 'className'>

export function SettingsSelect({
  children,
  disabled,
  ...props
}: SettingsSelectProps): React.JSX.Element {
  return (
    <span className="relative mt-1.5 block">
      <select
        {...props}
        disabled={disabled}
        className="h-9 w-full appearance-none rounded-control border border-border-strong bg-surface-raised py-0 pl-2.5 pr-8 text-body text-primary outline-none focus:border-focus focus:ring-2 focus:ring-accent-soft disabled:cursor-not-allowed disabled:bg-surface-muted disabled:opacity-60"
      >
        {children}
      </select>
      <ChevronDown
        aria-hidden="true"
        className={`pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-secondary ${disabled ? 'opacity-45' : ''}`}
        strokeWidth={1.75}
      />
    </span>
  )
}
