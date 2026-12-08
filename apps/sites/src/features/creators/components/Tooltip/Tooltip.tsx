import type { ReactNode } from 'react'
import { Tooltip as UiTooltip } from '@dcl/one-ui'
import styles from './Tooltip.module.css'

const MAX_WIDTH = 320

type Props = {
  content: ReactNode
  children: ReactNode
  asChild?: boolean
  placement?: 'top' | 'bottom' | 'left' | 'right'
  describeChild?: boolean
  testId?: string
}

export function Tooltip({
  content,
  children,
  asChild = false,
  describeChild = false,
  testId = 'tooltip',
  placement = 'top'
}: Props) {
  const empty = content === null || content === undefined || content === false
  // A trigger of its own keeps its wrapper while there is nothing to say, so content arriving later does not
  // remount it (and drop its focus).
  if (empty && !asChild) return <>{children}</>
  return (
    <UiTooltip
      content={
        <span className={styles.content} data-testid={testId}>
          {content}
        </span>
      }
      disabled={empty}
      side={placement}
      portal
      keepInViewport
      arrow
      maxWidth={MAX_WIDTH}
      tipClassName={styles.tip}
      labelChild={!describeChild}
    >
      {asChild ? (
        children
      ) : (
        <button type="button" className={styles.trigger} data-testid={`${testId}-trigger`}>
          {children}
        </button>
      )}
    </UiTooltip>
  )
}
