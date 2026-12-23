// Go to a place and stay there.
import { parsePlaces } from '../../driver/places.ts'
import { defineScenario } from '../../driver/scenario.ts'

export default defineScenario({
  name: 'stand',
  params: { place: 'genesis' },
  async run({ params, enter, phase }) {
    const [place] = parsePlaces(params.place!)
    if (!place) throw new Error('place names nowhere to stand')
    await enter(place)
    await phase(`at ${place.name}`, { holdSeconds: 45 })
  }
})
