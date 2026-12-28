import { useState, type ReactNode } from 'react'

interface SideChatStageProps {
  stageKey: string
  depth: number
  children: ReactNode
  className?: string | undefined
}

interface StageState {
  activeKey: string
  activeDepth: number
  direction: 1 | -1
  animate: boolean
}

/**
 * Lightweight horizontal push/pop stage animating push (`+12px -> 0`, 180ms `--ease-silk-out`)
 * and pop (`-12px -> 0`, 160ms `--ease-silk-out`) on the active layer without DOM tree cloning.
 */
export function SideChatStage({
  stageKey,
  depth,
  children,
  className,
}: SideChatStageProps): ReactNode {
  const [state, setState] = useState<StageState>({
    activeKey: stageKey,
    activeDepth: depth,
    direction: 1,
    animate: false,
  })

  let { direction, animate } = state
  if (stageKey !== state.activeKey) {
    direction = depth >= state.activeDepth ? 1 : -1
    animate = true
    setState({
      activeKey: stageKey,
      activeDepth: depth,
      direction,
      animate,
    })
  }

  return (
    <div
      className={
        className
          ? `pact-side-chat-stage relative flex h-full min-h-0 flex-1 flex-col overflow-hidden ${className}`
          : 'pact-side-chat-stage relative flex h-full min-h-0 flex-1 flex-col overflow-hidden'
      }
    >
      <div
        key={stageKey}
        data-stage-state="active"
        data-direction={direction}
        data-animate={animate ? 'true' : 'false'}
        className="pact-side-chat-stage-layer relative z-1 flex h-full min-h-0 flex-1 flex-col bg-surface"
      >
        {children}
      </div>
    </div>
  )
}
