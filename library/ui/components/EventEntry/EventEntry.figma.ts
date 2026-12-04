// url=<DCL_FIGMA_FILE>?node-id=8034-2357
// source=components/EventEntry/EventEntry.tsx
// component=EventEntry
// contract=1
// states=hover
import figma from 'figma'

const instance = figma.selectedInstance
const product = instance.getEnum('product', { web: 'web', explorer: 'explorer' })
const state = instance.getEnum('state', {
  read: 'false',
  unread: 'true',
  hover: 'false',
  floating: 'false'
})
const titleLayer = instance.findText('New item received!')
const descriptionLayer = instance.findText('Long hair is already in your Backpack.')
const timeLayer = instance.findText('Now')
const title = titleLayer.type === 'TEXT' ? titleLayer.textContent : ''
const description = descriptionLayer.type === 'TEXT' ? descriptionLayer.textContent : ''
const time = timeLayer.type === 'TEXT' ? timeLayer.textContent : ''
const floating = instance.getEnum('state', {
  read: false,
  unread: false,
  hover: false,
  floating: true
})

export default {
  example: floating
    ? figma.tsx`<EventEntry variant="floating" title="${title}" description="${description}" time="${time}" image={image} badge={badge} openLabel={openLabel} onOpen={onOpen} onDismiss={onDismiss} />`
    : figma.tsx`<EventEntry variant="${product}" title="${title}" description="${description}" time="${time}" image={image} badge={badge} unread={${state}} />`,
  imports: ["import { EventEntry } from '@dcl/one-ui'"],
  id: 'event-entry',
  metadata: { nestable: true }
}
