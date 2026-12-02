import {
  AssetLoad, AvatarMovement, AvatarMovementInfo, BackgroundTextureMode, engine, InputAction,
  inputSystem, PointerFilterMode, Transform, UiBackground, UiText, UiTransform, YGPositionType, YGUnit,
} from '@dcl/sdk/ecs'
import { Quaternion } from '@dcl/sdk/math'
import { advance, JOG_SPEED, SPRINT_SPEED, WALK_SPEED, wrapAngle, type Intent, type Motion, type ReversalMode } from './controller.ts'
import { advanceDclJogPivot, type PivotRelease } from './dcl-pivot-brake.ts'
import data from './turn-data.ts'
import { matchLoop, transitionCost, type Sample } from './pose-match.ts'

type Loop = 'Idle' | 'Walk' | 'Jog' | 'Run'
type RunningGait = 'Jog' | 'Run'
type MovingGait = Exclude<Loop, 'Idle'>
type TurnAngle = 90 | 180
interface Turn { src: string; side: -1 | 1; duration: number; exitTime: number }
interface ComparisonChoice { id: string; label: string; clips?: readonly Turn[] }
const comparison = (data as typeof data & { comparison?: readonly ComparisonChoice[] }).comparison
let comparisonIndex = Math.max(0, comparison?.findIndex(mode => mode.id === 'authored') ?? 0)
const clip = (name: keyof typeof data.lengths) => `assets/animations/${name}.glb`
const gaitSpeed = { Walk: WALK_SPEED, Jog: JOG_SPEED, Run: SPRINT_SPEED }
const motion: Motion = { speed: 0, directionX: 0, directionZ: 1, vx: 0, vz: 0, yaw: 0 }
const intent: Intent = { x: 0, z: 0, speed: 0 }
const velocity = { x: 0, y: -1.5, z: 0 }
const down = { x: 0, y: -1, z: 0 }
const soundless: string[] = []
let initialized = false
let matching = true
let reversalMode: ReversalMode = 'flow'
let reverseSide: -1 | 1 = 1
let toggleHeld = false
let inertiaHeld = false
let previousInput = 4
let gait: Loop = 'Idle'
let activeTurn: Turn | undefined
let turnTime = 0
let stopTime = 0
let playTime = 0
let cadence = 1
let rate = 1
let previousSrc = ''
const observed: Sample = { src: '', time: 0 }
const heldBeforeRelease = { gait: 'Jog' as MovingGait, pose: { src: '', time: 0 }, vx: 0, vz: 0, speed: 0 }
const RELEASE_GAP = comparison ? .14 : .085
let releaseAge = RELEASE_GAP
let cameraYaw: number | undefined
let cameraArc = 0
let quietCameraTime = 0
let notice = ''
let noticeUntil = 0
let shown = ''

const axis = (positive: InputAction, negative: InputAction) => Number(inputSystem.isPressed(positive)) - Number(inputSystem.isPressed(negative))

export function main(): void {
  AssetLoad.create(engine.addEntity(), { assets: Object.keys(data.poses) })
  const banner = engine.addEntity()
  UiTransform.create(banner)
  Object.assign(UiTransform.getMutable(banner), {
    positionType: YGPositionType.YGPT_ABSOLUTE, positionTop: 12, positionTopUnit: YGUnit.YGU_POINT,
    positionLeft: 29, positionLeftUnit: YGUnit.YGU_PERCENT, width: 42, widthUnit: YGUnit.YGU_PERCENT,
    height: 32, heightUnit: YGUnit.YGU_POINT, pointerFilter: PointerFilterMode.PFM_NONE,
  })
  UiBackground.create(banner, { color: { r: .04, g: .05, b: .07, a: .8 }, textureMode: BackgroundTextureMode.STRETCH, uvs: [] })
  UiText.create(banner, { value: comparison ? 'Run · A/D or W/S · E selects a transition' : 'Arcade · Match · Flow · E/F compare', fontSize: 15 })
  console.log('[mm-arcade] mode=pivot')
  console.log('[mm-arcade] reversal=flow')
  if (comparison) console.log(`[mm-pivot-ab] variant=${comparison[comparisonIndex].id}`)

  engine.addSystem(systemDt => {
    const player = Transform.getOrNull(engine.PlayerEntity)
    const camera = Transform.getOrNull(engine.CameraEntity)
    const info = AvatarMovementInfo.getOrNull(engine.PlayerEntity)
    if (!player || !camera || !info) return
    const dt = Math.min(.1, info.previousStepTime || info.stepTime || systemDt)
    if (dt <= 0) return

    const playerYaw = Quaternion.toEulerAngles(player.rotation).y * Math.PI / 180
    if (!initialized || (!motion.reversal && !motion.flow && motion.speed === 0 && Math.abs(wrapAngle(playerYaw - motion.yaw)) > .03)) {
      motion.yaw = playerYaw
      initialized = true
    }

    const toggling = inputSystem.isPressed(InputAction.IA_PRIMARY)
    if (toggling && !toggleHeld && comparison) {
      comparisonIndex = (comparisonIndex + 1) % comparison.length
      console.log(`[mm-pivot-ab] variant=${comparison[comparisonIndex].id}`)
    } else if (toggling && !toggleHeld) {
      matching = !matching
      noticeUntil = 0
      console.log(`[mm-arcade] mode=${matching ? 'pivot' : 'loops'}`)
    }
    toggleHeld = toggling
    const ir = inputSystem.isPressed(InputAction.IA_SECONDARY)
    if (ir && !inertiaHeld && !comparison) {
      reversalMode = reversalMode === 'flow' ? 'brake' : reversalMode === 'brake' ? 'quick' : 'flow'
      activeTurn = undefined
      console.log(`[mm-arcade] reversal=${reversalMode}`)
    }
    inertiaHeld = ir

    const fwd = axis(InputAction.IA_FORWARD, InputAction.IA_BACKWARD)
    const right = axis(InputAction.IA_RIGHT, InputAction.IA_LEFT)
    const input = (fwd + 1) * 3 + right + 1
    const moving = input !== 4
    const changed = input !== previousInput
    previousInput = input
    const walk = inputSystem.isPressed(InputAction.IA_WALK)
    const sprint = inputSystem.isPressed(InputAction.IA_MODIFIER)
    const yaw = Quaternion.toEulerAngles(camera.rotation).y * Math.PI / 180
    const cameraStep = cameraYaw === undefined ? 0 : wrapAngle(yaw - cameraYaw)
    cameraYaw = yaw
    const diagonal = Math.hypot(fwd, right) || 1
    intent.x = (Math.sin(yaw) * fwd + Math.cos(yaw) * right) / diagonal
    intent.z = (Math.cos(yaw) * fwd - Math.sin(yaw) * right) / diagonal
    intent.speed = !moving ? 0 : walk ? WALK_SPEED : sprint ? SPRINT_SPEED : JOG_SPEED

    const feedback = info.activeAnimationState
    playTime = feedback?.src === previousSrc ? feedback.playbackTime : playTime + dt * rate
    observed.src = feedback?.src ?? previousSrc
    observed.time = feedback?.playbackTime ?? playTime
    const actual = info.actualVelocity
    const incomingX = actual?.x ?? motion.vx
    const incomingZ = actual?.z ?? motion.vz
    const incomingSpeed = Math.hypot(incomingX, incomingZ)
    if (changed && !moving && gait !== 'Idle') {
      heldBeforeRelease.gait = gait
      heldBeforeRelease.pose.src = observed.src
      heldBeforeRelease.pose.time = observed.time
      heldBeforeRelease.vx = incomingX
      heldBeforeRelease.vz = incomingZ
      heldBeforeRelease.speed = incomingSpeed
      releaseAge = 0
    }
    const steering = Math.abs(cameraStep) >= dt * .8
    quietCameraTime = steering ? 0 : quietCameraTime + dt
    if (!moving || changed || quietCameraTime > .11 || (steering && cameraStep * cameraArc < 0)) cameraArc = 0
    if (moving && !changed && !activeTurn && steering) cameraArc += cameraStep
    const curveStep = Math.abs(cameraArc) >= Math.PI / 3
    let turnRequest: Turn | undefined
    let fallback: Turn | undefined
    let flowRequest = false
    let pivotRelease: PivotRelease | undefined
    let profile: MovingGait = walk ? 'Walk' : sprint && gait === 'Run' ? 'Run' : 'Jog'
    let angle: TurnAngle | undefined
    const choice = comparison?.[comparisonIndex]
    if ((changed || curveStep) && moving) {
      const fromRelease = releaseAge < RELEASE_GAP
      const from = fromRelease ? heldBeforeRelease.gait : gait
      const speed = fromRelease ? heldBeforeRelease.speed : incomingSpeed
      const x = fromRelease ? heldBeforeRelease.vx : incomingX
      const z = fromRelease ? heldBeforeRelease.vz : incomingZ
      const dot = (intent.x * x + intent.z * z) / Math.max(.01, speed)
      angle = dot < -.8 ? 180 : dot < .47 || curveStep ? 90 : undefined
      const comparingJog = choice !== undefined && angle === 180 && from === 'Jog' && !walk && !sprint
      const useFlow = angle === 180 && reversalMode === 'flow' && from !== 'Idle' && (!comparingJog || choice.id !== 'quick')
      if (comparingJog && useFlow && fromRelease) pivotRelease = { x, z, elapsed: releaseAge }
      const running = from === 'Jog' || from === 'Run'
      const candidates = useFlow && speed >= data.flowTiming[from].minSpeed ? data.flows[from]
        : running && !walk && speed > 3 && angle ? data.turns[from][angle] : undefined
      if (candidates && from !== 'Idle') {
        const headingDelta = wrapAngle(Math.atan2(intent.x, intent.z) - Math.atan2(x, z))
        const side = curveStep ? Math.sign(cameraArc) : Math.sign(headingDelta)
        const pose = fromRelease ? heldBeforeRelease.pose : observed
        let closest: Turn | undefined
        let cost = Infinity
        for (const candidate of candidates) {
          if ((angle === 90 || dot > -.985) && candidate.side !== side) continue
          const candidateCost = transitionCost(pose, candidate.src)
          if (candidateCost >= cost) continue
          cost = candidateCost
          closest = candidate
        }
        if (closest && angle === 180) {
          reverseSide = closest.side
          if (useFlow) profile = from
        }
        const selected = comparingJog ? choice.clips?.find(turn => turn.side === reverseSide) : closest
        if (selected && matching) {
          turnRequest = selected
          flowRequest = useFlow
          if (useFlow && running && !comparingJog) fallback = data.turns[from][180].find(turn => turn.side === selected.side)
          gait = from
        }
      }
    }
    if (curveStep) cameraArc = 0
    releaseAge = moving ? RELEASE_GAP : releaseAge + dt
    if (choice && profile === 'Jog' && !walk && !sprint && choice.id !== 'quick') {
      advanceDclJogPivot(motion, intent, dt, reverseSide, actual, pivotRelease)
    } else {
      const mode = choice && profile === 'Jog' && !walk && !sprint ? 'quick' : reversalMode
      advance(motion, intent, dt, reverseSide, mode, data.flowTiming[profile], actual)
    }
    if (flowRequest && !motion.flow) turnRequest = fallback

    if (changed && !moving && incomingSpeed > 2.6) stopTime = data.lengths.Jog_Stop
    if (moving) stopTime = 0
    if (!moving || (changed && !turnRequest) || !matching) activeTurn = undefined
    let seek: number | undefined
    if (activeTurn && turnTime >= activeTurn.duration) {
      seek = activeTurn.exitTime
      activeTurn = undefined
    }
    if (turnRequest) {
      activeTurn = turnRequest
      turnTime = 0
      seek = 0
      notice = curveStep ? 'Arc step' : `${angle}° ${turnRequest.side > 0 ? 'right' : 'left'}`
      noticeUntil = .8
    }

    velocity.x = motion.vx
    velocity.z = motion.vz
    const keepStride = !walk && (motion.reversal || motion.flow) && (gait === 'Jog' || (gait === 'Run' && sprint))
    const nextGait: Loop = !moving ? 'Idle' : keepStride ? gait : motion.speed < 2.6 ? 'Walk' : sprint && motion.speed > 9.5 ? 'Run' : 'Jog'
    if (!activeTurn && nextGait !== gait) {
      const changingStride = gait !== 'Idle' && nextGait !== 'Idle'
      seek = matching && changingStride ? matchLoop(observed, clip(nextGait)) : undefined
      if (changingStride) {
        notice = `${gait} → ${nextGait}${seek === undefined ? '' : ` @ ${seek.toFixed(2)} s`}`
        noticeUntil = .8
      }
      gait = nextGait
    }
    const stopping = stopTime > 0
    const src = activeTurn?.src ?? (stopping ? clip('Jog_Stop') : clip(gait))
    const targetRate = gait === 'Idle' ? 1 : Math.min(1.18, Math.max(.72, motion.speed / gaitSpeed[gait]))
    const targetCadence = gait === 'Idle' ? 1 : targetRate / data.lengths[gait]
    cadence += (targetCadence - cadence) * (1 - Math.exp(-dt / .13))
    rate = activeTurn || stopping || gait === 'Idle' ? 1 : Math.min(1.35, Math.max(.55, cadence * data.lengths[gait]))
    const transitionSeconds = activeTurn ? (src.includes('_Flow_') || src.includes('DCL_Pivot_') ? .045 : .075) : stopping ? .09 : .17
    if (src !== previousSrc || seek !== undefined) {
      playTime = seek ?? 0
      previousSrc = src
      console.log(`[mm-arcade] clip=${src}${seek === undefined ? '' : ` seek=${seek.toFixed(3)}`}`)
    }
    AvatarMovement.createOrReplace(engine.PlayerEntity, {
      velocity, orientation: (-motion.yaw * 180 / Math.PI + 360) % 360, groundDirection: down,
      animation: { src, loop: !activeTurn && !stopping, speed: rate, idle: gait === 'Idle' && !stopping,
        transitionSeconds, playbackTime: seek, sounds: soundless },
    })
    if (activeTurn) turnTime += dt
    stopTime = Math.max(0, stopTime - dt)
    noticeUntil = Math.max(0, noticeUntil - dt)
    const displayGait = gait === 'Jog' ? 'Run' : gait === 'Run' ? 'Sprint' : gait
    const status = choice ? `${comparisonIndex + 1}/${comparison?.length} · ${choice.label} · E · ${noticeUntil > 0 ? notice : displayGait}`
      : `Arcade · ${matching ? 'Match' : 'Basic'} · ${reversalMode[0].toUpperCase()}${reversalMode.slice(1)} · ${noticeUntil > 0 ? notice : gait} · E/F`
    if (status !== shown) UiText.getMutable(banner).value = shown = status
  })
}
