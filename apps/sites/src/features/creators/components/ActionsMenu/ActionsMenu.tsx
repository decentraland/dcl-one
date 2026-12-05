import { KebabMenu, type ContextMenuItem } from '@dcl/one-ui'
import { portalRoot } from '../../portalRoot'
import { Button } from '../Button'
import { MoreHorizIcon } from '../Icons'
import styles from './ActionsMenu.module.css'

type Props = {
  label: string
  variant?: 'header' | 'row'
  tone?: 'default' | 'dark'
  testId: string
  items: (ContextMenuItem | false | null | undefined | '')[]
}

export function ActionsMenu({ label, variant = 'header', tone = 'default', testId, items }: Props) {
  return (
    <KebabMenu
      label={label}
      appearance="creators"
      tone={tone === 'dark' ? 'dark' : undefined}
      portalTarget={portalRoot}
      menuTestId={`${testId}-menu`}
      renderTrigger={trigger => (
        <Button
          {...trigger}
          className={styles.trigger}
          variant={variant === 'row' ? 'secondary' : 'glass'}
          size="icon"
          data-compact={variant === 'row' || undefined}
          data-testid={testId}
        >
          <MoreHorizIcon fontSize={variant === 'row' ? 'small' : 'medium'} />
        </Button>
      )}
      items={close => items.filter((item): item is ContextMenuItem => Boolean(item)).map(item => {
        if (item.kind == null || item.kind === 'item') {
          return { ...item, onClick: () => { close(); item.onClick?.() } }
        }
        return item
      })}
    />
  )
}
