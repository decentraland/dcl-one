// url=<DCL_FIGMA_FILE>?node-id=16228-10
// source=components/Skeleton/Skeleton.tsx
// component=Skeleton
// contract=1
import figma from 'figma'
const instance = figma.selectedInstance

// The neutral tone is the grey block of dark surfaces, which pulses where Figma's sweeps a sheen.
const tone = instance.getEnum('tone', { Purple: '', Neutral: ' tone="neutral"' })
// The two ends of the sheen's sweep, which the component animates.
const phase = instance.getEnum('phase', { start: '', end: '' })

export default {
  example: figma.tsx`<Skeleton${tone}${phase} />`,
  imports: ["import { Skeleton } from '@dcl/one-ui'"],
  id: 'skeleton'
}
