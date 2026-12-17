// url=<DCL_FIGMA_FILE>?node-id=8712-2783
// source=components/Chip/Chip.tsx
// component=Chip
// contract=1
// states=state,icon#17862:338
import figma from 'figma'
const instance = figma.selectedInstance

// The Explorer's filled md pill is the `pill` Chip, drawn from this component. The web product (Tabs' `pillIcon`), the
// outlined style, the lg and sm sizes, the disabled state and the mobile viewport have no Chip
// contract. The icon is the caller's glyph.
const product = instance.getEnum('product', { explorer: '' })
const style = instance.getEnum('style', { filled: '' })
const size = instance.getEnum('size', { md: '' })
const selected = instance.getEnum('selected', { false: '', true: ' selected' })
const state = instance.getEnum('state', { default: '', hover: '', pressed: '' })
const viewport = instance.getEnum('viewport', { desktop: '' })
const label = instance.getString('label#17862:169')

export default {
  example: figma.tsx`<Chip variant="pill" label="${label}" icon={icon}${selected}${product}${style}${size}${state}${viewport} onClick={onClick} />`,
  imports: ["import { Chip } from '@dcl/one-ui'"],
  id: 'pill-icon-text'
}
