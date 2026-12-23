// Two players meet in a world and each sees the other wave.
import type { Explorer } from '../../driver/explorer.ts'
import { defineScenario } from '../../driver/scenario.ts'
import { until } from '../../driver/wait.ts'

export default defineScenario({
  name: 'meet',
  client: { connections: 'required' },
  params: { world: 'flagtag.dcl.eth' },
  async run({ explorer, params, enter, open, phase }) {
    const world = { name: params.world!, realm: params.world! }
    await enter(world)
    const friend = await open('friend')
    await friend.enter(world)
    await phase('the friend waves', { holdSeconds: 5 }, () => seesWave(explorer, friend.explorer))
    await phase('the player waves back', { holdSeconds: 5 }, () => seesWave(friend.explorer, explorer))
  }
})

/** `waver` waves once `viewer` has its avatar, and `viewer` sees it. */
async function seesWave(viewer: Explorer, waver: Explorer): Promise<void> {
  // others may be there too
  const { address } = await waver.myAvatar()
  const seen = async (): Promise<string | undefined> => {
    const avatar = (await viewer.avatarState('all')).find((report) => report.kind === 'otherPlayer' && report.address?.toLowerCase() === address?.toLowerCase())
    return avatar?.rendered?.processed ? (avatar.emote?.urn ?? 'no emote') : undefined
  }
  const before = await until(seen, (emote) => emote !== undefined, { timeoutMs: 60_000, what: 'the other player to appear' })
  if (/wave/i.test(before!)) throw new Error('the other player waves already')
  await waver.emote('wave')
  await until(seen, (emote) => /wave/i.test(emote ?? ''), { timeoutMs: 15_000, intervalMs: 100, what: "the other player's wave" })
}
