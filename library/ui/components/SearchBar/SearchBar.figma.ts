// url=<DCL_FIGMA_FILE>?node-id=16809-46167
// source=components/SearchBar/SearchBar.tsx
// component=SearchBar
// contract=1
// states=state
import figma from 'figma'
const instance = figma.selectedInstance

// SearchBar's `semiTransparent` appearance is the 48px lg field with its magnifier as `leading`. The states that
// open a list under the field and the sm, xs and mobile sizes have no SearchBar contract yet. searchbar-white has
// no matching SearchBar look, so it stays unmapped.
const state = instance.getEnum('state', { idle: '', hover: '', focused: '', filled: '' })
const size = instance.getEnum('size', { lg: '' })

export default {
  example: figma.tsx`<SearchBar appearance="semiTransparent" label="Search" placeholder={placeholder} leading={searchIcon} value={value} onValueChange={setValue} onClear={clear}${state}${size} />`,
  imports: ["import { SearchBar } from '@dcl/one-ui'"],
  id: 'searchbar-semi-transparent'
}
