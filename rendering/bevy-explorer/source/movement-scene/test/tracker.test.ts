import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CHARACTER_ANIMATOR, LOCOMOTION } from '../src/character-animator'
import { ClipTracker, LEAD_FRAME, markTime, STEP_MARKS } from '../src/sounds'
import { DT } from './player'
import { seeded } from './random'
import { movementTick } from './tracker'

const { walk } = LOCOMOTION
const LENGTH = CHARACTER_ANIMATOR.clips[walk].length
const report = (at: number, speed = 1) => ({ src: walk, speed, playbackTime: at % LENGTH, duration: LENGTH })

// The marks a tracker with a `lead` takes of a walk played from its start on frames of `frames` s at `speed`: each
// mark's index, the tick it is taken on and the time it falls at.
function taken(lead: number, frames: number[], speed = 1) {
  const tracker = new ClipTracker(lead)
  tracker.crossed(movementTick(0, walk, undefined, 0))
  let time = 0
  return frames.flatMap((frame, tick) => {
    time += frame
    const t = movementTick(time, walk, report(time * speed, speed))
    return tracker.crossed(t).map((c) => ({ mark: c.mark, tick, time: markTime(t, c) }))
  })
}

test('a lead takes the marks of the same run in the same order, each once, that many frames sooner', () => {
  const frames = Array.from({ length: 600 }, () => DT)
  const heard = taken(0, frames)
  assert.ok(heard.length >= 2 * Math.floor((600 * DT) / LENGTH))
  for (const lead of [1, 2, 3]) {
    const ahead = taken(lead, frames)
    heard.forEach((h, k) => {
      assert.equal(ahead[k].mark, h.mark)
      assert.ok(Math.abs(ahead[k].time - h.time) < 1e-6, 'the same mark, at the same time')
      // the first mark lies on the walk's first frame, where no lead reaches back
      if (k > 0) assert.equal(h.tick - ahead[k].tick, lead, `${lead} frames sooner`)
    })
  }
})

test('on uneven frames a lead takes every mark once, no later than it is heard and no sooner than the longest lead', () => {
  for (let seed = 1; seed <= 20; seed++) {
    const random = seeded(seed)
    const frames = Array.from({ length: 400 }, () => (random() < 0.05 ? 0.1 + 0.15 * random() : 0.005 + 0.03 * random()))
    const clock = frames.map((_, i) => frames.slice(0, i + 1).reduce((a, b) => a + b, 0))
    for (const speed of [0.5, 1, 2]) {
      const heard = taken(0, frames, speed)
      const ahead = taken(2, frames, speed)
      assert.ok(heard.length > 5)
      heard.forEach((h, k) => {
        assert.equal(ahead[k].mark, h.mark)
        assert.ok(ahead[k].tick <= h.tick)
        assert.ok(h.time - clock[ahead[k].tick] <= 2 * LEAD_FRAME + 1e-6)
      })
      assert.ok(ahead.length - heard.length <= 1, 'at most the mark the end cuts off')
    }
  }
})

test("a restart takes the old run's marks up to its last report, with no lead over it, and then the restart's", () => {
  const [, left] = STEP_MARKS[walk]
  for (const lead of [0, 2]) {
    const tracker = new ClipTracker(lead)
    tracker.crossed(movementTick(0, walk, undefined, left - 0.2))
    // the restart's tick reads the old run's last report, short of the left foot's mark
    assert.deepEqual(tracker.crossed(movementTick(1, walk, report(left - 0.005), 0.1)), [])
    // and the restart's own reports count from its start
    assert.deepEqual(tracker.crossed(movementTick(2, walk, report(0.1 + DT))), [])
    // one past the mark: it counts on the restart's tick
    const past = new ClipTracker(lead)
    past.crossed(movementTick(0, walk, undefined, left - 0.2))
    assert.deepEqual(past.crossed(movementTick(1, walk, report(left + 0.005), 0.1)).map((c) => c.mark), [1])
  }
})

test('a clip played backwards takes no mark, whatever the lead', () => {
  for (const lead of [0, 2]) {
    const tracker = new ClipTracker(lead)
    tracker.crossed(movementTick(0, walk, undefined, 0.6))
    for (let i = 1; i <= 20; i++) assert.deepEqual(tracker.crossed(movementTick(i, walk, report(0.6 - i * DT, -1))), [])
  }
})
