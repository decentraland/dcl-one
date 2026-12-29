// url=<DCL_FIGMA_FILE>?node-id=15599-30721
// source=components/NavBar/NavBar.tsx
// component=NavBar
// contract=1
// required=signed-in

// Hand-written component: viewport is CSS media queries, so the mapping keeps only the properties that
// change the API. Balances and the account come from the app's data.
import figma from 'figma'
const instance = figma.selectedInstance
const property0 = instance.getEnum('signed-in', {
  'false': ' signIn={signIn}',
  'true': ' account={account} notifications={notifications} accountActions={accountActions}'
})
const property1 = instance.getEnum('balances', {
  'none': '',
  'credits-mana': ' balances={{ credits, mana, polygonMana }}',
  'credits': ' balances={{ credits }}'
})
const theme = instance.getEnum('theme', { dark: '', light: ' theme="light"' })
const viewport = instance.getEnum('viewport', { 'large-desktop': '', desktop: '', mobile: '' })
export default {
  example: figma.tsx`<NavBar sections={sections}${theme}${property0}${property1}${viewport} />`,
  imports: ["import { NavBar } from '@dcl/one-ui'"],
  id: "NavBar",
  metadata: { nestable: true }
}
