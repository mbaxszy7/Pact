import type { JSX } from 'react'

export type LazySurfaceSkeletonVariant = 'page' | 'inspector' | 'modal'

export function LazySurfaceSkeleton({
  variant = 'page',
}: {
  readonly variant?: LazySurfaceSkeletonVariant
}): JSX.Element {
  if (variant === 'modal') {
    return (
      <output
        className="fixed inset-0 z-50 flex items-center justify-center bg-canvas/55 p-4"
        aria-busy="true"
      >
        <div className="w-full max-w-md space-y-4 rounded-card border border-border bg-surface-raised p-5 shadow-xl">
          <div className="pact-skeleton-shimmer h-5 w-44 rounded-control" />
          <div className="space-y-2.5">
            <div className="pact-skeleton-shimmer h-3.5 w-full rounded-control" />
            <div className="pact-skeleton-shimmer h-3.5 w-4/5 rounded-control" />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <div className="pact-skeleton-shimmer h-8 w-20 rounded-control" />
            <div className="pact-skeleton-shimmer h-8 w-24 rounded-control" />
          </div>
        </div>
      </output>
    )
  }

  if (variant === 'inspector') {
    return (
      <output className="flex h-full w-full flex-col gap-4 bg-surface p-4" aria-busy="true">
        <div className="flex items-center justify-between gap-3 border-b border-border pb-3">
          <div className="pact-skeleton-shimmer h-4 w-40 rounded-control" />
          <div className="flex items-center gap-2">
            <div className="pact-skeleton-shimmer h-6 w-14 rounded-control" />
            <div className="pact-skeleton-shimmer h-6 w-6 rounded-control" />
          </div>
        </div>
        <div className="space-y-2.5">
          <div className="pact-skeleton-shimmer h-3.5 w-5/6 rounded-control" />
          <div className="pact-skeleton-shimmer h-3.5 w-2/3 rounded-control" />
          <div className="pact-skeleton-shimmer h-3.5 w-3/4 rounded-control" />
        </div>
        <div className="pact-skeleton-shimmer min-h-40 flex-1 rounded-card" />
      </output>
    )
  }

  return (
    <output className="block h-full w-full overflow-hidden bg-canvas" aria-busy="true">
      <div className="mx-auto w-full max-w-[48rem] space-y-6 px-section py-spacious sm:px-spacious">
        <div className="space-y-2.5 border-b border-border pb-section">
          <div className="pact-skeleton-shimmer h-7 w-52 rounded-control" />
          <div className="pact-skeleton-shimmer h-4 w-96 max-w-full rounded-control" />
        </div>
        <div className="space-y-4">
          <div className="pact-skeleton-shimmer h-28 w-full rounded-card" />
          <div className="pact-skeleton-shimmer h-36 w-full rounded-card" />
          <div className="pact-skeleton-shimmer h-24 w-full rounded-card" />
        </div>
      </div>
    </output>
  )
}
