// url=<DCL_FIGMA_FILE>?node-id=16305-929
// source=components/ButtonDownload/ButtonDownload.tsx
// component=ButtonDownload
// contract=1

// Hand-written component: viewport is CSS media queries (767px and under), so neither value adds a prop.
import figma from 'figma'
const instance = figma.selectedInstance

const variant = instance.getEnum('variant', { primary: 'primary', secondary: 'secondary' })
const size = instance.getEnum('size', { xl: 'xl', lg: 'lg', md: 'md', sm: 'sm' })
const state = instance.getEnum('state', {
  default: '',
  hover: '',
  pressed: '',
  disabled: ' disabled',
  loading: ' loading'
})
const viewport = instance.getEnum('viewport', { desktop: '', mobile: '' })
const labelLayer = instance.findText('label')
const label = labelLayer.type === 'TEXT' ? labelLayer.textContent : ''

export default {
  example: figma.tsx`<ButtonDownload variant="${variant}" size="${size}"${viewport}${state} label="${label}" href={href} />`,
  imports: ["import { ButtonDownload } from '@dcl/one-ui'"],
  id: 'button-download',
  metadata: { nestable: true }
}
