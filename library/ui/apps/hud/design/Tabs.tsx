
import { CountBadge, Tabs as SharedTab, TabsBar } from '@dcl/one-ui'
import { releasePointerFocus } from '../lib/pressedWith'

export interface TabItem<T extends string = string> {
  id: T
  label: React.ReactNode
  icon?: React.ReactNode
  iconAfter?: React.ReactNode
  badge?: number
  badgeMax?: number
  disabled?: boolean
}

export interface TabsProps<T extends string> {
  items: readonly TabItem<T>[]
  value: T
  onChange: (id: T) => void
  variant?: 'pill' | 'underline' | 'section' | 'shop' | 'subtab'
  fill?: boolean
  className?: string
  'aria-label'?: string
}

export function Tabs<T extends string>({
  items,
  value,
  onChange,
  variant = 'pill',
  fill = false,
  className,
  'aria-label': ariaLabel
}: TabsProps<T>): React.JSX.Element {
  return (
    <TabsBar appearance="hud" variant={variant} fill={fill} className={className} label={ariaLabel ?? ''}>
      {items.map((it) => (
        <SharedTab
          key={it.id}
          appearance="hud"
          selected={it.id === value}
          disabled={it.disabled}
          onClick={(event) => {
            releasePointerFocus(event)
            onChange(it.id)
          }}
          label={
            <>
              {it.icon}
              {it.label}
              {it.iconAfter}
              {it.badge ? <CountBadge count={it.badge} max={it.badgeMax} size={fill ? 'xs' : 'sm'} announce /> : null}
            </>
          }
        />
      ))}
    </TabsBar>
  )
}
