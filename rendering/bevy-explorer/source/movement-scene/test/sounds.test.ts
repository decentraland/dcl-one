import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import {
  AnimationParameters, JOG_CLIP_SPEED, ModelState, PlayedClip, RUN_CLIP_SPEED, WALK_CLIP_SPEED,
} from '../src/animation-parameters'
import { Animator } from '../src/animator'
import { CHARACTER_ANIMATOR, LOCOMOTION } from '../src/character-animator'
import { AvatarSounds, sinceMarkCrossed } from '../src/sounds'
import { GlideProp } from '../src/glide-prop'
import { DT, model, Player } from './player'

const name = (src: string) => src.replace(/^.*\//, '')
const frames = (n: number) => n / 60

// When a foot lands (s into each clip): the right foot, then the left.
const FOOT_DOWN: Record<string, number[]> = {
  [LOCOMOTION.walk]: [frames(1), frames(31)],
  [LOCOMOTION.jog]: [frames(3), frames(23)],
  [LOCOMOTION.run]: [frames(1), frames(17)],
}
// Each gait at the ground speed that brings the movement blend to it, and the clip it plays there.
const GAITS = [
  ['walk', WALK_CLIP_SPEED, LOCOMOTION.walk],
  ['jog', JOG_CLIP_SPEED, LOCOMOTION.jog],
  ['run', RUN_CLIP_SPEED, LOCOMOTION.run],
] as const
// s, the float error a playback time summed over ticks may carry
const SLACK = 1e-6
// A report at `playbackTime` is the first at or past `mark` when it lies less than a frame of the clip, `frame` s,
// past it.
const firstPastMark = (playbackTime: number, mark: number, frame = DT) =>
  playbackTime >= mark - SLACK && playbackTime < mark + frame + SLACK
const WALK = /^avatar_footstep_walk0[1-8]\.wav$/
const LIGHT = /^avatar_footstep_light0[1-4]\.wav$/
const RUN = /^avatar_footstep_run0[1-8]\.wav$/
const STEP = /^avatar_footstep_(walk|light|run)\d\d\.wav$/
const DOUBLE_JUMP = 'avatar_double_jump.mp3'

// `clock`: the scene's clock the sounds read on the tick, the time before it: at a lag of 0 that of the report in
// `played`, at 1 a frame ahead of it, as in the engine.
// `start`: the playback time the tick published for its clip, when it started the clip part way.
type Heard = { time: number; clock: number; sounds: string[]; played: PlayedClip | undefined; state: string; start: number | undefined }

// The scene's animation and sounds over ticks of 1/60 s, with the engine in the loop: each tick the parameters, the base
// layer and the sounds update as index.ts updates them, reading the engine's report, and the engine then plays the
// published clip for a frame. `lag`: the ticks by which the engine's report reaches the scene late. At 0 a tick reads
// the report of the frame the last tick published for; at 1, the one before, so the tick after a switch of clip still
// reads the old clip, as the engine reports it. The scene's clock stays on the time before the tick at any lag, so at
// 1 it runs a frame ahead of the report, as in the engine: the previousStepTime the scene sums (index.ts) covers the
// frame before the tick, while the clip report it reads with it is the engine's playback before that frame.
class Scene {
  readonly parameters = new AnimationParameters(() => 0)
  readonly animator = new Animator(CHARACTER_ANIMATOR)
  readonly sounds = new AvatarSounds()
  // the report the next tick reads
  played: PlayedClip | undefined = undefined
  // the clip the engine plays, and its reports the scene has yet to read, oldest first
  private playing: PlayedClip | undefined = undefined
  private readonly reports: (PlayedClip | undefined)[]
  time = 0
  heard: Heard[] = []

  constructor(lag = 0) {
    this.reports = Array.from({ length: lag }, () => undefined)
  }

  tick(m: ModelState, height = 0, dt = DT) {
    this.time += dt
    const tick = this.parameters.update(m, dt, this.played, dt)
    const pose = this.animator.update(tick.params, dt)
    const src = pose.scene === 'locomotion' ? tick.locomotion.src : pose.clip
    // the start the scene publishes for the clip, as index.ts does
    const start = src !== undefined && pose.entered && pose.seek !== undefined ? pose.seek * CHARACTER_ANIMATOR.clips[src].length
      : pose.scene === 'locomotion' ? tick.locomotion.playbackTime : undefined
    // the sounds' clock is the scene's: the time before this tick, whatever the report's lag
    const sounds = this.sounds.update({
      time: this.time - dt, pose, locomotion: tick.locomotion, start, played: this.played, gait: tick.gait,
      moveBlend: this.parameters.moveBlend, jumpingOrFalling: tick.jumpingOrFalling, newJump: tick.newJump, height,
      glideProp: m.glideProp,
    })
    this.heard.push({
      time: this.time, clock: this.time - dt, sounds: sounds.map(name), played: this.played, state: pose.state, start,
    })
    const speed = pose.scene === 'locomotion' ? tick.locomotion.speed : pose.speed
    this.playing = src === undefined ? undefined : this.play(src, speed, start, dt)
    this.reports.push(this.playing)
    this.played = this.reports.shift()
  }

  // The engine's frame of `dt` s on the published clip: from the start published for it, else on from where the
  // engine plays it, else from its first frame.
  private play(src: string, speed: number, start: number | undefined, dt: number): PlayedClip {
    const clip = CHARACTER_ANIMATOR.clips[src]
    const from = start ?? (this.playing?.src === src ? this.playing.playbackTime : 0)
    const t = from + dt * speed
    return { src, speed, playbackTime: clip.loop ? t % clip.length : Math.min(t, clip.length), duration: clip.length }
  }

  // The steps heard: the ticks with a footstep, with the playback time of the report they read.
  steps(): Heard[] {
    return this.heard.filter((h) => h.sounds.some((s) => STEP.test(s)))
  }
}

// `seconds` at a gait and ground speed, after a second to settle, in ticks of `dt()` s; the steps of that stretch.
function hold(gait: ModelState['gait'], horizontalSpeed: number, seconds = 3, o: Partial<ModelState> = {}, dt = () => DT): Heard[] {
  const scene = new Scene()
  const run = (s: number, m: () => ModelState) => {
    for (let t = 0; t < s - 1e-9;) {
      const d = dt()
      scene.tick(m(), 0, d)
      t += d
    }
  }
  run(1, () => model({ gait, horizontalSpeed }))
  scene.heard = []
  run(seconds, () => model({ gait, horizontalSpeed, ...o }))
  return scene.steps()
}

test('each gait steps as a foot lands, on marks inside its clip, two to a cycle', () => {
  for (const [gait, speed, clip] of GAITS) {
    const length = CHARACTER_ANIMATOR.clips[clip].length
    const marks = FOOT_DOWN[clip]
    for (const mark of marks) assert.ok(mark < length, `${name(clip)}: mark ${mark} is past the clip's ${length} s`)
    const steps = hold(gait, speed)
    assert.ok(steps.every((s) => s.played?.src === clip), `${gait} plays ${name(clip)}`)
    // a step is heard on the first report at or past its mark
    const hit = steps.map((s) => marks.findIndex((m) => firstPastMark(s.played!.playbackTime, m)))
    assert.ok(hit.every((i) => i >= 0), `${gait}: steps at ${steps.map((s) => s.played!.playbackTime.toFixed(3))} s of the clip, marks ${marks}`)
    assert.ok(hit.every((i, k) => k === 0 || i !== hit[k - 1]), `${gait}: the feet alternate`)
    assert.ok(Math.abs(steps.length - 2 * 3 / length) <= 1, `${gait}: ${steps.length} steps in 3 s of a ${length} s cycle`)
  }
})

test('a jog steps with the light footsteps, a walk with the walk\'s, a run with the run\'s', () => {
  const sounds = (gait: ModelState['gait'], speed: number) => hold(gait, speed).flatMap((h) => h.sounds)
  const jog = sounds('jog', 8), walk = sounds('walk', 1.5), run = sounds('run', 10)
  assert.ok(jog.length > 0 && jog.every((s) => LIGHT.test(s)), `jog: ${jog}`)
  assert.ok(walk.length > 0 && walk.every((s) => WALK.test(s)), `walk: ${walk}`)
  assert.ok(run.length > 0 && run.every((s) => RUN.test(s)), `run: ${run}`)
})

// The scene's time at which the foot of a heard step landed: its report's clock, less the playback since the latest
// mark at or before the report's playback time or, when none is, since the clip's last mark one loop back.
function markTime(h: Heard): number {
  const { src, playbackTime, duration, speed } = h.played!
  const marks = FOOT_DOWN[src]
  const before = marks.filter((m) => m <= playbackTime + 1e-9)
  const since = before.length > 0 ? playbackTime - before[before.length - 1] : playbackTime + duration - marks[marks.length - 1]
  return h.clock - since / speed
}

test('a move the engine makes steps with the sounds of the gait its speed plays, with no key held', () => {
  // a timed movePlayerTo: the keys stand, the engine's speed picks the gait
  for (const [speed, clip, sound] of [[9, LOCOMOTION.jog, LIGHT], [12, LOCOMOTION.run, RUN]] as const) {
    const scene = new Scene()
    for (let i = 0; i < 60; i++) scene.tick(model({ engineMoveSpeed: speed }))
    scene.heard = []
    for (let i = 0; i < 3 * 60; i++) scene.tick(model({ engineMoveSpeed: speed }))
    const steps = scene.steps()
    assert.ok(steps.length >= 3, `${speed} m/s: ${steps.length} steps`)
    assert.ok(steps.every((s) => s.played?.src === clip), `${speed} m/s plays ${name(clip)}`)
    const sounds = steps.flatMap((h) => h.sounds)
    assert.ok(sounds.every((s) => sound.test(s)), `${speed} m/s: ${sounds}`)
  }
})

test('at 60 Hz steps are never closer than the gait\'s minimum interval, even on a clip a scene speeds up', () => {
  // a scene's gait five times faster than the default: the clip's marks come every 0.1 s (walk) or so
  for (const [gait, speed, interval] of [['walk', 7.5, 0.37], ['jog', 40, 0.31], ['run', 50, 0.25]] as const) {
    const steps = hold(gait, speed)
    assert.ok(steps.length >= 3, `${gait}: ${steps.length} steps`)
    // a tick hears a step up to a tick after its mark, so the interval holds between the marks' times
    const marks = steps.map(markTime)
    const gaps = marks.slice(1).map((m, i) => m - marks[i])
    assert.ok(Math.min(...gaps) >= interval - 1e-9, `${gait}: marks ${gaps.map((g) => g.toFixed(3))} s apart`)
  }
})

test('a mark crossed by a loop wrap counts from its own time, before or after the clip\'s end', () => {
  const marks = [0.1, 0.9]
  // forward past a mark, then past none
  assert.equal(sinceMarkCrossed(0.05, 0.12, 1, marks), 0.12 - 0.1)
  assert.equal(sinceMarkCrossed(0.12, 0.2, 1, marks), undefined)
  // wrapped from 0.95 to 0.15: the mark at 0.1 after the start
  assert.ok(Math.abs(sinceMarkCrossed(0.95, 0.15, 1, marks)! - 0.05) < 1e-9)
  // wrapped from 0.85 to 0.05: the mark at 0.9 before the clip's end, 0.15 s of playback ago
  assert.ok(Math.abs(sinceMarkCrossed(0.85, 0.05, 1, marks)! - 0.15) < 1e-9)
  // wrapped from 0.85 to 0.15: both marks, the one after the start the latest
  assert.ok(Math.abs(sinceMarkCrossed(0.85, 0.15, 1, marks)! - 0.05) < 1e-9)
  // a step back of less than half the clip is backward play, not a wrap
  assert.equal(sinceMarkCrossed(0.4, 0.05, 1, marks), undefined)
})

test('at a low frame rate every foot that lands still steps, at the gait\'s default speed', () => {
  // a tick is late on the mark by up to its length, so two heard steps can be a tick closer than their marks: the
  // minimum interval counts from the marks, not from the ticks that hear them
  for (const [gait, speed, clip] of GAITS) {
    const length = CHARACTER_ANIMATOR.clips[clip].length
    // steady rates, and uneven ticks of 8 and 45 ms in turn
    for (const hz of [40, 30, 25, 20, 'uneven'] as const) {
      let i = 0
      const steps = hold(gait, speed, 10, {}, hz === 'uneven' ? () => (i++ % 2 === 0 ? 0.008 : 0.045) : () => 1 / hz)
      const at = hz === 'uneven' ? 'on uneven ticks' : `at ${hz} Hz`
      assert.ok(steps.length > 0 && steps.every((s) => s.played?.src === clip), `${gait} ${at} plays ${name(clip)}`)
      assert.ok(Math.abs(steps.length - 2 * 10 / length) <= 1, `${gait} ${at}: ${steps.length} steps in 10 s of a ${length} s cycle`)
    }
  }
})

test('no step sounds off the ground', () => {
  // moving off the ground but not yet falling: the Movement state still plays the walk
  const air = new Scene()
  for (let i = 0; i < 60; i++) air.tick(model({ gait: 'walk', horizontalSpeed: 1.5 }))
  air.heard = []
  for (let i = 0; i < 60; i++) air.tick(model({ gait: 'walk', horizontalSpeed: 1.5, grounded: false, verticalSpeed: -1 }))
  assert.ok(air.heard.every((h) => h.state === 'Movement' && h.played?.src === LOCOMOTION.walk), 'the walk plays')
  assert.deepEqual(air.steps(), [])
})

test('no step sounds at a movement blend of 0.1 or less', () => {
  // a creep: the walk plays (an avatar that moves plays at least the walk) at a movement blend of 0.067
  const scene = new Scene()
  for (let i = 0; i < 4 * 60; i++) scene.tick(model({ gait: 'walk', horizontalSpeed: 0.1 }))
  assert.ok(scene.parameters.moveBlend > 0 && scene.parameters.moveBlend <= 0.1, `blend ${scene.parameters.moveBlend}`)
  assert.ok(scene.heard.some((h) => h.played?.src === LOCOMOTION.walk), 'the walk plays')
  assert.deepEqual(scene.steps(), [])
})

test('an air jump sounds the double jump once, as it starts; the ground jump sounds the jump', () => {
  const player = new Player()
  const scene = new Scene()
  const tick = (onGround: boolean) => {
    player.tick(onGround)
    scene.tick(player.model(onGround), player.s.y)
  }
  for (let i = 0; i < 30; i++) tick(true)
  player.press()
  tick(true)
  for (let i = 0; i < 5; i++) tick(false)
  player.release()
  for (let i = 0; i < 18; i++) tick(false)
  player.press()
  tick(false)
  player.release()
  for (let i = 0; i < 60; i++) tick(false)

  const heard = scene.heard.filter((h) => h.sounds.length > 0)
  const doubleJumps = heard.filter((h) => h.sounds.includes(DOUBLE_JUMP))
  assert.equal(doubleJumps.length, 1, `heard ${JSON.stringify(heard.map((h) => h.sounds))}`)
  const started = scene.heard.findIndex((h) => h.state === 'Double Jump')
  assert.equal(scene.heard.indexOf(doubleJumps[0]), started, 'on the tick the Double Jump state starts')
  const jumps = heard.filter((h) => h.sounds.some((s) => /^avatar_footstep_jump0[1-3]\.wav$/.test(s)))
  assert.equal(jumps.length, 1, 'the ground jump alone sounds the jump')
  assert.ok(jumps[0].time < doubleJumps[0].time)
})

test('landing into a walk, a jog or a run steps on the first mark its clip crosses after the start it is published at', () => {
  // the Grounded state's landing clip, then the Movement state's clip from part way into it: the walk's first mark lies
  // before that start, the jog's and the run's after it. With the engine's report a tick late, the tick after the start
  // still reads the landing clip.
  for (const lag of [0, 1]) for (const [gait, speed, clip] of GAITS) {
    const at = lag === 0 ? gait : `${gait}, the report a tick late`
    const player = new Player()
    const scene = new Scene(lag)
    const tick = (onGround: boolean) => {
      player.tick(onGround)
      scene.tick(player.model(onGround, { gait, horizontalSpeed: speed }), player.s.y)
    }
    for (let i = 0; i < 60; i++) tick(true)
    player.press()
    tick(true)
    for (let i = 0; i < 5; i++) tick(false)
    player.release()
    for (let i = 0; i < 300 && (player.s.y > 0 || player.s.vy > 0); i++) tick(false)
    scene.heard = []
    for (let i = 0; i < 60; i++) tick(true)

    const entered = scene.heard.find((h) => h.state === 'Movement' && h.start !== undefined)
    assert.ok(entered !== undefined, `${at}: the Movement state starts its clip part way`)
    const start = entered.start!
    const after = scene.heard.slice(scene.heard.indexOf(entered) + 1)
    const first = after.find((h) => h.sounds.some((s) => STEP.test(s)))
    assert.ok(first !== undefined && first.played?.src === clip, `${at}: steps on ${name(clip)}`)
    const mark = FOOT_DOWN[clip].find((m) => m > start)!
    // a step is heard on the first report at or past the mark, not before it
    assert.ok(firstPastMark(first.played!.playbackTime, mark),
      `${at}: from ${start.toFixed(3)} s the first step is heard at ${first.played!.playbackTime.toFixed(3)} s of the clip, ` +
      `its first mark after the start ${mark.toFixed(3)} s`)
  }
})

test('a switch of gait clip steps only once the new clip crosses a mark, while the engine still reports the old one', () => {
  // walk to jog from each tick of a walk's cycle in turn, with the engine's report a tick late: the switch tick
  // publishes the jog's start, at the walk's normalized time, and the next tick, which publishes no start, still reads
  // the walk. Every step after the switch is heard on the jog's first report at or past one of its marks.
  const marks = FOOT_DOWN[LOCOMOTION.jog]
  for (let walked = 60; walked < 120; walked++) {
    const scene = new Scene(1)
    for (let i = 0; i < walked; i++) scene.tick(model({ gait: 'walk', horizontalSpeed: 2.5 }))
    scene.heard = []
    for (let i = 0; i < 60; i++) scene.tick(model({ gait: 'jog', horizontalSpeed: JOG_CLIP_SPEED }))
    const at = `after ${walked} ticks of the walk`
    const switched = scene.heard.findIndex((h) => h.start !== undefined)
    assert.ok(switched >= 0, `${at}: the jog starts part way`)
    const start = scene.heard[switched].start!
    assert.equal(scene.heard[switched + 1].played?.src, LOCOMOTION.walk, `${at}: the next tick reads the walk`)
    const steps = scene.heard.slice(switched + 1).filter((h) => h.sounds.some((s) => STEP.test(s)))
    assert.ok(steps.length > 0 && steps.every((h) => h.played?.src === LOCOMOTION.jog), `${at}: steps on the jog`)
    for (const { played } of steps) {
      const { playbackTime, speed } = played!
      assert.ok(marks.some((m) => firstPastMark(playbackTime, m, speed * DT)),
        `${at}: from ${start.toFixed(3)} s a step is heard at ${playbackTime.toFixed(3)} s of the jog, ` +
        `marks ${marks.map((m) => m.toFixed(3))} s`)
    }
  }
})

test('a gait clip resumed after a pose without marks counts from its start, not from where it was left', () => {
  // the walk is tracked from clearly past its second mark (the first report is past it, so no step is heard), left for
  // an idle, then resumed with no start; the engine's first report of it comes late (a low frame rate), past both
  // marks: the steps are those crossed from the clip's start, not from the old time
  const walk = CHARACTER_ANIMATOR.clips[LOCOMOTION.walk].length
  const [first, second] = FOOT_DOWN[LOCOMOTION.walk]
  const left = second + 2 * DT
  const late = second + 3 * DT
  const sounds = new AvatarSounds()
  const gaitPose = { state: 'Movement', scene: 'locomotion', speed: 1, loop: true, blend: 0, entered: false }
  const idlePose = { state: 'Idle', scene: 'clip', speed: 1, loop: true, blend: 0, entered: false }
  let time = 0
  const tick = (pose: typeof gaitPose, played: PlayedClip | undefined) => {
    time += DT
    return sounds.update({
      time, pose, locomotion: { src: LOCOMOTION.walk, speed: 1, playbackTime: undefined, transitionSeconds: 0 }, start: undefined,
      played, gait: 'walk', moveBlend: 1.5, jumpingOrFalling: false, newJump: false, height: 0,
      glideProp: GlideProp.CLOSED,
    }).map(name)
  }
  const report = (playbackTime: number): PlayedClip => ({ src: LOCOMOTION.walk, speed: 1, playbackTime, duration: walk })
  const idle = (playbackTime: number): PlayedClip =>
    ({ src: LOCOMOTION.idle, speed: 1, playbackTime, duration: CHARACTER_ANIMATOR.clips[LOCOMOTION.idle].length })
  // the walk tracked past its second mark, then an idle, then the walk again while the engine still reports the idle
  tick(gaitPose, report(second + DT))
  tick(gaitPose, report(left))
  tick(idlePose, idle(DT))
  assert.deepEqual(tick(gaitPose, idle(2 * DT)), [])
  // the first report of the resumed walk is already past both marks: one step, for the mark it crossed last
  const heard = tick(gaitPose, report(late))
  assert.equal(heard.length, 1, `heard ${JSON.stringify(heard)} at ${late.toFixed(3)} s of the walk, from its start past ${first.toFixed(3)} and ${second.toFixed(3)} s`)
  assert.match(heard[0], STEP)
  // and no more until the clip crosses its next mark
  assert.deepEqual(tick(gaitPose, report(late + DT)), [])
})

test('a landing sounds after a drop of more than half a metre, not after a smaller one', () => {
  const landings = (drop: number) => {
    const scene = new Scene()
    for (let i = 0; i < 30; i++) scene.tick(model())
    for (let i = 0; i < 10; i++) scene.tick(model({ grounded: false, verticalSpeed: -1 }), drop * (1 - i / 10))
    scene.tick(model(), 0)
    return scene.heard.flatMap((h) => h.sounds).filter((s) => /^avatar_footstep_land0[12]\.wav$/.test(s))
  }
  assert.deepEqual(landings(0.45), [])
  assert.equal(landings(0.55).length, 1)
})

test('every sound the scene lists is a file of the scene', () => {
  const listed = new Set<string>()
  for (const gait of ['walk', 'jog', 'run'] as const) {
    for (const h of hold(gait, { walk: 1.5, jog: 8, run: 10 }[gait], 3)) for (const s of h.sounds) listed.add(s)
  }
  assert.ok(listed.size > 0)
  for (const s of listed) assert.ok(existsSync(`assets/sounds/avatar/${s}`), `assets/sounds/avatar/${s}`)
  assert.ok(existsSync(`assets/sounds/avatar/${DOUBLE_JUMP}`))
})
