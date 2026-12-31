// Visit places over and over, to see what stays in memory from one visit to the next.
import { parsePlaces } from '../../driver/places.ts'
import { defineScenario } from '../../driver/scenario.ts'

export default defineScenario({
  name: 'tour',
  params: { places: 'genesis flagtag.dcl.eth', visits: '6' },
  timeoutMs: 60 * 60_000,
  async run({ params, enter, travel, phase }) {
    const places = parsePlaces(params.places!)
    const visits = Number(params.visits)
    if (places.length < 2) throw new Error('a tour needs two places or more: use stand for one')
    if (!Number.isInteger(visits) || visits < 1) throw new Error(`visits must be a whole number, not "${params.visits}"`)
    const stops = Array.from({ length: visits }, () => places).flat()
    // back at the first, so the last visit of every place is followed by a trip too
    for (const [index, place] of [...stops, places[0]!].entries()) {
      await (index === 0 ? enter(place) : travel(place))
      await phase(`at ${place.name}`, { holdSeconds: 15 })
    }
  }
})
