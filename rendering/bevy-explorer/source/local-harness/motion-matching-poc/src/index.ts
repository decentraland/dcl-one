import {
  AssetLoad, AvatarMovement, AvatarMovementInfo, BackgroundTextureMode, engine, InputAction,
  inputSystem, PointerFilterMode, Transform, UiBackground, UiText, UiTransform, YGPositionType, YGUnit, type Entity,
} from '@dcl/sdk/ecs'
import { Quaternion } from '@dcl/sdk/math'
import { advance, heading, resetMotion, RUN_SPEED, WALK_SPEED, wrapAngle, type GroundMotion, type MoveIntent } from './dynamics.ts'
import { clips, clipPath, GroundAnimator, type Mode } from './matcher.ts'

const motion: GroundMotion = { vx: 0, vz: 0, ax: 0, az: 0, yaw: 0, yawRate: 0 }
const intent: MoveIntent = { vx: 0, vz: 0 }
const animator = new GroundAnimator()
const velocity = { x: 0, y: -1.5, z: 0 }
const down = { x: 0, y: -1, z: 0 }
const noSounds: string[] = []
let mode: Mode = 'matching'
let previousInput = 0
let toggleHeld = false
let manualSeekHeld = false
let initialized = false
let lastFeedback = ''
let status: Entity
let shownMode: Mode | undefined
let shownClip = ''
let shownCoverage = false

const axis = (positive: InputAction, negative: InputAction): number => Number(inputSystem.isPressed(positive)) - Number(inputSystem.isPressed(negative))

export function main(): void {
  AssetLoad.create(engine.addEntity(), { assets: clips.map(clipPath) })
  status = engine.addEntity()
  UiTransform.create(status)
  Object.assign(UiTransform.getMutable(status), {
    positionType: YGPositionType.YGPT_ABSOLUTE, positionTop: 12, positionTopUnit: YGUnit.YGU_POINT,
    positionLeft: 33, positionLeftUnit: YGUnit.YGU_PERCENT,
    width: 34, widthUnit: YGUnit.YGU_PERCENT, height: 36, heightUnit: YGUnit.YGU_POINT,
    pointerFilter: PointerFilterMode.PFM_NONE,
  })
  UiBackground.create(status, { color: { r: 0.04, g: 0.05, b: 0.07, a: 0.78 }, textureMode: BackgroundTextureMode.STRETCH, uvs: [] })
  UiText.create(status, { value: 'Loading motion clips', fontSize: 15 })
  console.log('[mm-poc] ready; E compares matching; F seeks; Shift+F toggles coverage')
  engine.addSystem(tick)
}

function tick(systemDt: number): void {
  const player = Transform.getOrNull(engine.PlayerEntity)
  const camera = Transform.getOrNull(engine.CameraEntity)
  const info = AvatarMovementInfo.getOrNull(engine.PlayerEntity)
  if (!player || !camera || !info) return
  const dt = Math.min(0.1, info.previousStepTime || info.stepTime || systemDt)
  if (dt <= 0) return

  const toggle = inputSystem.isPressed(InputAction.IA_PRIMARY)
  if (toggle && !toggleHeld) {
    mode = mode === 'matching' ? 'simple' : 'matching'
    animator.reset()
    console.log(`[mm-poc] mode=${mode}`)
  }
  toggleHeld = toggle
  const manualSeek = inputSystem.isPressed(InputAction.IA_SECONDARY)
  const pressedF = manualSeek && !manualSeekHeld
  const coverageChord = inputSystem.isPressed(InputAction.IA_MODIFIER)
  const seekProbe = pressedF && !coverageChord
  if (pressedF && coverageChord) {
    animator.onSearch = animator.onSearch ? undefined : search => console.log('[mm-coverage] ' + JSON.stringify(search))
    console.log('[mm-coverage] ' + (animator.onSearch ? 'on' : 'off'))
  }
  manualSeekHeld = manualSeek

  const forward = axis(InputAction.IA_FORWARD, InputAction.IA_BACKWARD)
  const right = axis(InputAction.IA_RIGHT, InputAction.IA_LEFT)
  const input = (forward + 1) * 3 + right + 1
  const changed = input !== previousInput
  previousInput = input
  const cameraYaw = Quaternion.toEulerAngles(camera.rotation).y * Math.PI / 180
  const walking = inputSystem.isPressed(InputAction.IA_WALK)
  const speed = walking ? WALK_SPEED : RUN_SPEED
  const limit = speed / Math.max(1, Math.hypot(forward, right))
  intent.vx = (Math.sin(cameraYaw) * forward + Math.cos(cameraYaw) * right) * limit
  intent.vz = (Math.cos(cameraYaw) * forward - Math.sin(cameraYaw) * right) * limit

  const actual = info.actualVelocity
  const requested = info.requestedVelocity
  const actualYaw = Quaternion.toEulerAngles(player.rotation).y * Math.PI / 180
  const yawError = Math.abs(wrapAngle(actualYaw - motion.yaw))
  const atRest = !forward && !right && Math.hypot(motion.vx, motion.vz) < 0.10 && Math.abs(motion.yawRate) < 0.15
  // The recorder and scene teleports can change the engine's facing while this controller is idle.
  const facingReplaced = yawError > 0.8 || (atRest && yawError > 0.025)
  if (!initialized || facingReplaced || (actual && requested && Math.hypot(requested.x - velocity.x, requested.z - velocity.z) > 1.25)) {
    resetMotion(motion, actual?.x ?? 0, actual?.z ?? 0, actualYaw)
    initialized = true
  } else if (actual && requested && Math.hypot(actual.x - requested.x, actual.z - requested.z) > 0.65) {
    motion.vx = actual.x
    motion.vz = actual.z
    motion.ax = motion.az = 0
  }

  const turn = heading(motion, intent) - motion.yaw < 0 ? -1 : 1
  const selected = animator.step(mode, motion, intent, dt, info.activeAnimationState, changed, turn, walking ? 'walk' : 'run')
  const coverage = Boolean(animator.onSearch)
  if (shownMode !== mode || shownClip !== selected.clip.name || shownCoverage !== coverage) {
    shownMode = mode
    shownClip = selected.clip.name
    shownCoverage = coverage
    const { kind, gait, turn: direction } = selected.clip
    const action = kind === 'turn' ? `${gait} 90° ${direction > 0 ? 'right' : 'left'}`
      : kind === 'pivot' ? `${gait} 180°`
      : selected.clip.name.slice('accad_'.length).replace(/_/g, ' ')
    const controls = coverage ? 'Coverage on' : 'E compare'
    UiText.getMutable(status).value = `${mode === 'matching' ? 'Motion Matching' : 'Clip start'} · ${action} · ${controls}`
  }
  advance(motion, intent, dt)
  velocity.x = motion.vx
  velocity.z = motion.vz

  const feedback = info.activeAnimationState
  if (feedback && feedback.src !== lastFeedback) {
    lastFeedback = feedback.src
    console.log(`[mm-poc] applied=${feedback.src} cursor=${feedback.playbackTime.toFixed(3)}`)
  }
  let seek = selected.seek
  if (seekProbe && feedback?.src === clipPath(selected.clip)) {
    const duration = selected.clip.duration
    seek = selected.clip.loop ? (feedback.playbackTime + duration * 0.5) % duration : duration * 0.55
  }
  if (seek !== undefined) console.log(`[mm-poc] ${mode} request=${selected.clip.name} seek=${seek.toFixed(3)}`)

  AvatarMovement.createOrReplace(engine.PlayerEntity, {
    velocity,
    // AvatarMovement applies yaw around Bevy's +Y. The SDK's forward axis has the opposite Z sign.
    orientation: (-motion.yaw * 180 / Math.PI + 360) % 360,
    groundDirection: down,
    animation: {
      src: clipPath(selected.clip), loop: selected.clip.loop, speed: selected.speed,
      idle: selected.clip.kind === 'idle', transitionSeconds: selected.fade,
      playbackTime: seek, sounds: noSounds,
    },
  })
}
