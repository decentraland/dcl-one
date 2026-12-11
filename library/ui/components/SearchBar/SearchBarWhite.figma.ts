// url=<DCL_FIGMA_FILE>?node-id=16809-46308
// source=components/SearchBar/SearchBar.tsx
// component=SearchBar
// contract=1
// states=state
import figma from 'figma'
const instance = figma.selectedInstance

// The white field is the Explorer HUD's light field: 42px, the snow fill, medium corners and a leading magnifier.
// `state` (idle, hover and the panels under it) is the field's own state and the caller's results, not a prop. Its
// 18px value and 19px magnifier differ from the design's 16px and 20px.
const state = instance.getEnum('state', {
  idle: '',
  hover: '',
  history: '',
  predictive: '',
  'not-found': '',
  'results-shop': '',
  'results-blog': ''
})

export default {
  example: figma.tsx`<SearchBar appearance="hud" variant="light" label="Search" placeholder="Search" value={value} onValueChange={setValue} onClear={clear} leading={<GeneralSearchBold />}${state} />`,
  imports: ["import { GeneralSearchBold, SearchBar } from '@dcl/one-ui'"],
  id: 'searchbar-white'
}
