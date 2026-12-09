import type { ReactNode } from 'react'
import { Button } from '../Button/Button'
import type { ContextMenuItem, MenuWhileOpen } from '../ContextMenu/ContextMenu'
import { KebabMenu } from '../ContextMenu/KebabMenu'
import styles from './ButtonSplit.module.css'

export type ButtonSplitVariant = 'primary' | 'secondary'
export type ButtonSplitSize = 'xl' | 'lg' | 'md' | 'sm'
export type ButtonSplitPart = 'main' | 'menu'

export interface ButtonSplitProps {
  /** The main action's visible label. */
  label: Exclude<ReactNode, null | undefined | boolean>
  onClick?: () => void
  /** The menu button's accessible name, and the menu's. */
  menuLabel: string
  /** The menu's entries. A pressed entry closes the menu before its action. With none enabled, the menu button is disabled. */
  items: ContextMenuItem[]
  variant?: ButtonSplitVariant
  size?: ButtonSplitSize
  /** Responsive uses the mobile dimensions below 768px or with a coarse primary pointer, as Button does. */
  viewport?: 'desktop' | 'mobile' | 'responsive'
  /** Disables both parts. */
  disabled?: boolean
  /** Draws one part hovered or pressed, for documentation. */
  forceState?: { part: ButtonSplitPart; state: 'hover' | 'pressed' }
  /** However the menu closed. */
  onMenuClosed?: () => void
  /** Registers the open menu with the host's cancel, as KebabMenu does. */
  whileOpen?: MenuWhileOpen
  className?: string
}

type PressedEntry = Extract<ContextMenuItem, { kind?: 'item' | 'submenu' }> | Extract<ContextMenuItem, { kind: 'option' }>

function closesMenu(item: ContextMenuItem): item is PressedEntry {
  return item.kind == null || item.kind === 'item' || item.kind === 'option'
}

/** Every entry a press finishes with, at any depth, closes the menu first; toggles and submenu rows keep it open. */
function closingOnPress(list: ContextMenuItem[], close: () => void): ContextMenuItem[] {
  return list.map((item): ContextMenuItem => {
    if (item.kind === 'submenu' && item.items) return { ...item, items: closingOnPress(item.items, close) }
    if (!closesMenu(item)) return item
    const run = item.onClick
    return {
      ...item,
      onClick: () => {
        close()
        run?.()
      }
    }
  })
}

function enabled(item: ContextMenuItem): boolean {
  if (item.kind === 'separator' || item.kind === 'title' || item.kind === 'caption' || item.kind === 'header') return false
  return item.disabled !== true
}

/**
 * Figma's `button-split`: the main action on the left and a chevron on the right that opens a menu of related actions
 * below it. Both parts are Buttons in the same variant and size; the menu is KebabMenu's, so it opens from the
 * keyboard (Enter, Space, Down, Up), closes on Escape, Tab or a press outside, and gives the focus back to the chevron.
 */
export function ButtonSplit({
  label,
  onClick,
  menuLabel,
  items,
  variant = 'primary',
  size = 'xl',
  viewport = 'desktop',
  disabled = false,
  forceState,
  onMenuClosed,
  whileOpen,
  className
}: ButtonSplitProps) {
  const menuDisabled = disabled || !items.some(enabled)
  const forced = (part: ButtonSplitPart) => (forceState?.part === part ? forceState.state : undefined)
  return (
    <div
      className={[styles.root, className].filter(Boolean).join(' ')}
      data-variant={variant}
      data-disabled={disabled || undefined}
    >
      <Button
        className={styles.main}
        variant={variant}
        size={size}
        viewport={viewport}
        disabled={disabled}
        forceState={forced('main')}
        onClick={onClick}
        label={label}
      />
      {/* A menu that turns unavailable while open is remounted closed, so none of its entries stays pressable. */}
      <KebabMenu
        key={menuDisabled ? 'unavailable' : 'available'}
        label={menuLabel}
        onClosed={onMenuClosed}
        whileOpen={whileOpen}
        items={(close) => closingOnPress(items, close)}
        trigger={(props, open) => (
          <Button
            {...props}
            onClick={menuDisabled ? undefined : props.onClick}
            onKeyDown={menuDisabled ? undefined : props.onKeyDown}
            className={styles.menu}
            variant={variant}
            size={size}
            viewport={viewport}
            disabled={menuDisabled}
            forceState={forced('menu')}
            data-open={open || undefined}
          >
            <svg className={styles.chevron} viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
          </Button>
        )}
      />
    </div>
  )
}
