import { createContext, useContext } from 'react'

export interface OpenCodeReviewOptions {
  readonly initialPath?: string | undefined
  readonly initialLine?: number | undefined
  readonly initialScope?: 'session' | 'uncommitted' | undefined
}

export interface OpenCodeTrailOptions {
  readonly runId?: string | undefined
  readonly trailId: string
  readonly stepId?: string | undefined
  readonly stepIndex?: number | undefined
}

export interface CodeReviewEntryContextValue {
  readonly canOpenCodeReview: boolean
  readonly sessionId?: string | undefined
  readonly openCodeReview: (options?: OpenCodeReviewOptions) => void
  readonly openCodeTrail?: ((options: OpenCodeTrailOptions) => void) | undefined
  readonly lastTrailStepById?: ReadonlyMap<string, number> | undefined
}

export const DISABLED_CODE_REVIEW_ENTRY: CodeReviewEntryContextValue = {
  canOpenCodeReview: false,
  sessionId: undefined,
  openCodeReview: () => undefined,
  openCodeTrail: undefined,
  lastTrailStepById: undefined,
}

export const CodeReviewEntryContext = createContext<CodeReviewEntryContextValue>(
  DISABLED_CODE_REVIEW_ENTRY,
)

export function useCodeReviewEntry(): CodeReviewEntryContextValue {
  return useContext(CodeReviewEntryContext)
}
