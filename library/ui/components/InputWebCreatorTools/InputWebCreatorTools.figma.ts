// url=<DCL_FIGMA_FILE>?node-id=15819-11187
// source=components/InputWebCreatorTools/InputWebCreatorTools.tsx
// component=InputWebCreatorTools
// contract=1

// The field takes its container's width, the only thing Figma's viewports change. The component is the web field, so
// neither `product` nor `viewport` adds a prop.
import figma from 'figma'
const instance = figma.selectedInstance
const mode = instance.getEnum('state', {
  default: '',
  focus: '',
  editing: '',
  highlighted: '',
  completed: '',
  error: ' error={error}',
  disabled: ' disabled'
})
const viewport = instance.getEnum('viewport', { desktop: '', mobile: '' })
const password = instance.getEnum('type', {
  text: '',
  'password-hidden': ' type="password" allowPasswordReveal',
  'password-shown': ' type="password" allowPasswordReveal'
})
const product = instance.getEnum('product', { web: '' })
export default {
  example: figma.tsx`<InputWebCreatorTools label={label} value={value} onChange={onChange}${mode}${password}${product}${viewport} />`,
  imports: ["import { InputWebCreatorTools } from '@dcl/one-ui'"],
  id: 'InputWebCreatorTools',
  metadata: { nestable: true }
}
