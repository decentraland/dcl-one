// url=<DCL_FIGMA_FILE>?node-id=12886-779
// source=components/Button/Button.tsx
// component=Button
// contract=1
// states=icon#15900:27
import figma from 'figma'
const instance = figma.selectedInstance

// Only the dark square has a Button look of its own; the light, transparent and rounded shapes have none yet
// (Button's `round` diameters follow the Sites controls, not this set's sizes).
const look = instance.getEnum('Shape', { 'Squared Dark': 'dark' })
const size = instance.getEnum('size', { xl: 'xl', lg: 'lg', md: 'md', sm: 'sm' })
const viewport = instance.getEnum('viewport', { desktop: 'desktop', mobile: 'mobile' })
const state = instance.getEnum('Status', { Default: '', Hover: ' forceState="hover"' })
const side = instance.getEnum('tooltip', {
  top: 'top',
  right: 'right',
  bottom: 'bottom',
  left: 'left'
})

export default {
  // The icon and the label (its accessible name and the tip) come from the caller.
  example: figma.tsx`<Tooltip label={label} side="${side}"><Button iconOnly variant="${look}" size="${size}" viewport="${viewport}"${state} aria-label={label} leadingIcon={icon} /></Tooltip>`,
  imports: ["import { Button, Tooltip } from '@dcl/one-ui'"],
  id: 'button-icon',
  metadata: { nestable: true }
}
