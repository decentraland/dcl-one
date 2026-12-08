// The menu behind the minimap panel's three dots, on the shared ContextMenu. First the scene's
// options: Set as Home, a separator, Copy Link and Reload Scene. Then, below a separator,
// "Minimap settings", which opens the rotation mode and the visualisation style beside it. Which
// markers show is the full map's Layers panel's.

import { MaskIcon } from '@dcl/one-ui'
import { useLayoutEffect, useRef } from 'react'
import { ContextMenu, type ContextMenuItem } from '../../design'
import reloadIcon from '../../assets/minimap/reload.png'
import type { MinimapRotation, MinimapStyle } from '@explorer-core/engine/protocol'
import { LinkMark } from './icons'
import styles from './MinimapSettings.module.css'

const ROTATION_LABELS: Array<{ value: MinimapRotation; label: string }> = [
  { value: 'camera', label: 'Rotate with camera' },
  { value: 'north', label: 'Fixed north' }
]

const STYLE_LABELS: Array<{ value: MinimapStyle; label: string }> = [
  { value: 'parcel', label: 'Parcel atlas' },
  { value: 'satellite', label: 'Satellite' },
  { value: 'imposters', label: 'Camera' }
]

export function MinimapSettings({
  rotation,
  onRotation,
  style,
  onStyle,
  hideStyle,
  home,
  onCopyLink,
  onReloadScene,
  focusFirst = false
}: {
  rotation: MinimapRotation
  onRotation: (r: MinimapRotation) => void
  style: MinimapStyle
  onStyle: (s: MinimapStyle) => void
  hideStyle: boolean
  home?: { on: boolean; onSet: () => void; onClear: () => void }
  onCopyLink?: () => void
  onReloadScene: () => void
  /** Opened from the keyboard: the menu's first row takes the focus. */
  focusFirst?: boolean
}): React.JSX.Element {
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    // The menu's Tab stop is its first enabled row. The host mounts the menu as it opens, so this runs then.
    if (focusFirst) root.current?.querySelector<HTMLElement>('[role="menu"] [tabindex="0"]')?.focus({ preventScroll: true })
  }, [focusFirst])
  // A choice persists at once and leaves the list open, as the menu has no confirm step.
  const settings: ContextMenuItem[] = [
    { kind: 'title', label: 'Rotation mode' },
    ...ROTATION_LABELS.map(
      (o): ContextMenuItem => ({ kind: 'option', label: o.label, checked: rotation === o.value, onClick: () => onRotation(o.value) })
    ),
    ...(hideStyle
      ? []
      : [
          { kind: 'title', label: 'Visualization style' } as const,
          ...STYLE_LABELS.map(
            (o): ContextMenuItem => ({ kind: 'option', label: o.label, checked: style === o.value, onClick: () => onStyle(o.value) })
          )
        ])
  ]
  const items: ContextMenuItem[] = [
    ...(home != null
      ? [
          { kind: 'toggle', label: 'Set as Home', checked: home.on, onChange: (on: boolean) => (on ? home.onSet() : home.onClear()) } as const,
          { kind: 'separator' } as const
        ]
      : []),
    ...(onCopyLink != null ? [{ label: 'Copy Link', icon: <LinkMark />, onClick: onCopyLink }] : []),
    { label: 'Reload Scene', icon: <MaskIcon src={reloadIcon} size={20} />, onClick: onReloadScene },
    { kind: 'separator' },
    { kind: 'submenu', label: 'Minimap settings', items: settings }
  ]

  return (
    <div ref={root} className={styles.menu}>
      <ContextMenu items={items} aria-label="Minimap settings" />
    </div>
  )
}
