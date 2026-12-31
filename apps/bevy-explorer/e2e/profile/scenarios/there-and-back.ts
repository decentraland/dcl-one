// Genesis Plaza, a short walk, a world, and the Plaza again.
import { PLAZA } from '../../driver/places.ts'
import { defineScenario } from '../../driver/scenario.ts'

export default defineScenario({
  name: 'there and back',
  client: { connections: 'required' },
  params: { world: 'flagtag.dcl.eth' },
  async run({ explorer, params, enter, travel, phase }) {
    await enter(PLAZA)
    await phase('walk', { holdSeconds: 5 }, async () => {
      const { x, y, z } = await explorer.position()
      await explorer.walkTo(x + 6, y, z + 6)
    })
    await travel({ name: params.world!, realm: params.world! })
    await travel(PLAZA)
  }
})
