// url=<DCL_FIGMA_FILE>?node-id=16809-46308
// source=components/SearchBar/SearchBar.tsx
// component=SearchBar
// contract=1
// states=state
import figma from 'figma'
const instance = figma.selectedInstance

// searchbar-white is the default SearchBar. The history, predictive, not-found and results states open a list
// under the field that SearchBar does not draw, so they stay unmapped.
const state = instance.getEnum('state', { idle: '', hover: '' })

export default {
  example: figma.tsx`<SearchBar label="Search" placeholder={placeholder} value={value} onValueChange={setValue} onClear={clear}${state} />`,
  imports: ["import { SearchBar } from '@dcl/one-ui'"],
  id: 'searchbar-white'
}
