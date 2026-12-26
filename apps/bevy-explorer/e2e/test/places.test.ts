// The Plaza's guide, which takes the camera a few seconds after the first arrival.
import assert from 'node:assert/strict'
import { beforeEach, describe, it } from 'node:test'
import { ConsoleError, FakeConsole } from '../driver/console.ts'
import { Explorer } from '../driver/explorer.ts'
import { endGuide, parsePlaces, place, PLAZA } from '../driver/places.ts'

const HELD = '{"cause":{"holder":"scene","mode":"cinematic","scene":"Genesis Plaza"}}'
const QUICK = { startMs: 60, pollMs: 1 }
/** Never waited out: a busy computer still sees the guide start. */
const PATIENT = { startMs: 10_000, pollMs: 1 }

describe('when the player has arrived at the Plaza', () => {
  let console_: FakeConsole
  let explorer: Explorer
  let guide: 'none' | 'coming' | 'playing' | 'ended'
  let looks: number

  beforeEach(() => {
    guide = 'coming'
    looks = 0
    console_ = new FakeConsole({
      // a client without the HUD has nothing to close first
      hud_read: () => {
        throw new ConsoleError('/hud_read', 'there is no HUD page')
      },
      camera_mode: (line) => {
        looks += 1
        if (guide === 'coming' && looks === 4) guide = 'playing'
        if (guide === 'playing') throw new ConsoleError(line, HELD)
        return '{}'
      },
      press_key: () => {
        if (guide === 'playing') guide = 'ended'
        return '{}'
      },
      world_state: JSON.stringify({ inWorld: true, arrivals: 1, keyboardClaimed: false })
    })
    explorer = new Explorer(console_)
  })

  describe('and the guide starts a little later', () => {
    beforeEach(() => endGuide(explorer, PATIENT))

    it('should wait for it and end it with one key', () => {
      assert.equal(guide, 'ended')
      assert.deepEqual(console_.sent('press_key'), ['/press_key KeyF'])
    })

    it('should not wait for it again on the next arrival', async () => {
      const before = looks
      await endGuide(explorer, PATIENT)
      assert.equal(looks, before)
    })
  })

  describe('and the guide could not be ended', () => {
    beforeEach(async () => {
      guide = 'playing'
      console_.run = ((run) => async (line: string) => {
        if (line.startsWith('/press_key')) throw new ConsoleError(line, 'the keyboard is taken')
        return run.call(console_, line)
      })(console_.run)
      await assert.rejects(endGuide(explorer, QUICK), /the keyboard is taken/)
    })

    it('should end it on the next arrival', async () => {
      console_.run = FakeConsole.prototype.run
      await endGuide(explorer, QUICK)
      assert.equal(guide, 'ended')
    })
  })

  describe('and there is no guide', () => {
    beforeEach(async () => {
      guide = 'none'
      await endGuide(explorer, QUICK)
    })

    it('should go on without pressing anything', () => {
      assert.deepEqual(console_.sent('press_key'), [])
    })

    it('should not wait for one on the next arrival', async () => {
      const before = looks
      await endGuide(explorer, QUICK)
      assert.equal(looks, before)
    })
  })

  describe('and the camera is refused for another reason', () => {
    it('should fail with it', async () => {
      console_ = new FakeConsole({
        hud_read: () => {
          throw new ConsoleError('/hud_read', 'there is no HUD page')
        },
        camera_mode: (line) => {
          throw new ConsoleError(line, 'no player')
        }
      })
      await assert.rejects(endGuide(new Explorer(console_), QUICK), /no player/)
    })
  })
})

describe('when places are read from a parameter', () => {
  it('should tell the Plaza, worlds and parcels apart', () => {
    assert.deepEqual(parsePlaces(' genesis  flagtag.dcl.eth -71,-18 '), [PLAZA, { name: 'flagtag.dcl.eth', realm: 'flagtag.dcl.eth' }, { name: '-71,-18', position: [-71, -18] }])
  })

  it('should tell a realm by its address', () => {
    assert.deepEqual(place('http://127.0.0.1:5147'), { name: 'http://127.0.0.1:5147', realm: 'http://127.0.0.1:5147' })
  })

  it('should refuse what is no place', () => {
    assert.throws(() => parsePlaces('genesis plaza'), /"plaza" is no place/)
  })
})
