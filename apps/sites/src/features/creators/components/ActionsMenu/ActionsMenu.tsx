import { Button, EditorKebabSmall, KebabMenu, type ContextMenuItem } from '@dcl/one-ui'
import { portalRoot } from '../../portalRoot'
import { MoreHorizIcon } from '../Icons'
import styles from './ActionsMenu.module.css'

/** No row opens a list beside it: the menu scrolls, which would cut that list off. */
type ActionsMenuItem = ContextMenuItem & { items?: never }

type Props = {
  label: string
  /** Compact 32px trigger for table rows; the default is the page-header icon button. */
  variant?: 'header' | 'row'
  /** `dark` sits the menu on the editor's dark surfaces instead of the violet ones. */
  tone?: 'default' | 'dark'
  /** Trigger test id; the open menu gets `${testId}-menu`. */
  testId: string
  /** Falsy entries are left out, so a caller can list its conditional rows inline. */
  items: (ActionsMenuItem | false | null | undefined)[]
}

/** The ⋯ menu of the creators pages: the shared KebabMenu, drawn over the page so a scrolling table never clips it. */
export function ActionsMenu({ label, variant = 'header', tone = 'default', testId, items }: Props) {
  return (
    <KebabMenu
      label={label}
      appearance="creators"
      tone={tone === 'dark' ? 'dark' : undefined}
      portalTarget={portalRoot}
      menuTestId={`${testId}-menu`}
      className={styles.wrap}
      trigger={trigger => (
        <Button
          {...trigger}
          iconOnly
          variant={tone !== 'dark' ? 'secondaryLight' : variant === 'row' ? 'outline' : 'secondary'}
          size={variant === 'row' ? 'sm' : 'md'}
          iconSize={variant === 'row' && tone === 'dark' ? 20 : 24}
          className={styles.trigger}
          data-compact={variant === 'row' || undefined}
          data-testid={testId}
        >
          {tone === 'dark' ? (
            <MoreHorizIcon fontSize={variant === 'row' ? 'small' : 'medium'} />
          ) : (
            <EditorKebabSmall className={styles.dots} data-variant={variant} />
          )}
        </Button>
      )}
      items={close =>
        items
          .filter((item): item is ActionsMenuItem => Boolean(item))
          .map(item =>
            item.kind == null || item.kind === 'item'
              ? {
                  ...item,
                  onClick: () => {
                    close()
                    item.onClick?.()
                  }
                }
              : item
          )
      }
    />
  )
}
