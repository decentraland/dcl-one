// url=<DCL_FIGMA_FILE>?node-id=15819-11187
// source=components/InputWebCreatorTools/InputWebCreatorTools.tsx
// component=InputWebCreatorTools
// contract=1
// states=viewport

// The field takes its container's width, the only thing Figma's viewports change. The component is the web field, so
// `product` adds no prop.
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
const password = instance.getEnum('type', {
  text: '',
  'password-hidden': ' type="password" allowPasswordReveal',
  'password-shown': ' type="password" allowPasswordReveal'
})
const product = instance.getEnum('product', { web: '' })
export default {
  example: figma.tsx`<InputWebCreatorTools label={label} value={value} onChange={onChange}${mode}${password}${product} />`,
  imports: ["import { InputWebCreatorTools } from '@dcl/one-ui'"],
  id: 'InputWebCreatorTools',
  metadata: { nestable: true }
}
