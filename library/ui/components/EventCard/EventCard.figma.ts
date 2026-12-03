// url=<DCL_FIGMA_FILE>?node-id=16295-37472
// source=components/EventCard/EventCard.tsx
// component=EventCard
// contract=1
import figma from 'figma'
const instance = figma.selectedInstance

const size = instance.getEnum('size', { small: 'small' })
const state = instance.getEnum('state', { default: '', hover: '' })
const live = instance.getEnum('live', { false: '', true: ' live' })
const reminder = instance.getEnum('reminder', { off: '' })

export default {
  example: figma.tsx`<EventCard variant="${size}" title={title} href={href} image={image} creator={creator} time={time} players={players} actions={actions}${state}${live}${reminder} />`,
  imports: ["import { EventCard } from '@dcl/one-ui'"],
  id: 'event-card'
}
