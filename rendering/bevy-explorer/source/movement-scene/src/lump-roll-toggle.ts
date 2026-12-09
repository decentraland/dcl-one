// A switch for the dust's and the ring's lump roll (ROLL_ARC in locomotion-vfx.ts), to compare the effects with and
// without it in a running explorer. Shift and 4 together turn the roll off or back on for every emitter; a note at the
// top of the screen says which for NOTE_SECONDS. The roll is on at the start, as the effects set it.
//
// Revert before merge: this file and its call in index.ts are a manual test aid.
import {
  engine, Entity, InputAction, inputSystem, ParticleSystem, PointerEventType, TextAlignMode, UiBackground, UiText,
  UiTransform, YGPositionType, YGUnit,
} from '@dcl/sdk/ecs'
import { Color4, Quaternion } from '@dcl/sdk/math'

// key 4, taken only with the run key (Shift) held, so a scene's own use of key 4 does not turn it
export const TOGGLE = InputAction.IA_ACTION_6
export const NOTE_SECONDS = 3

// the start rotation of each emitter while the roll is off, to give back when it comes on
const rolls = new Map<Entity, Quaternion.MutableQuaternion>()
let on = true
let note: Entity | undefined
let noteLeft = 0

export function lumpRollOn(): boolean {
  return on
}

// Turns the roll of every particle emitter of the scene off (each starts upright) or back to the roll it had.
export function setLumpRoll(next: boolean) {
  if (next === on) return
  on = next
  for (const [entity, particles] of engine.getEntitiesWith(ParticleSystem)) {
    if (!on) {
      const r = particles.initialRotation ?? Quaternion.Identity()
      rolls.set(entity, Quaternion.create(r.x, r.y, r.z, r.w))
      ParticleSystem.getMutable(entity).initialRotation = Quaternion.Identity()
    } else {
      const r = rolls.get(entity)
      if (r !== undefined) ParticleSystem.getMutable(entity).initialRotation = r
    }
  }
  if (on) rolls.clear()
}

function showNote() {
  if (note === undefined) {
    note = engine.addEntity()
    UiTransform.create(note, {
      ...UiTransform.schema.create(),
      positionType: YGPositionType.YGPT_ABSOLUTE,
      positionTop: 64,
      positionTopUnit: YGUnit.YGU_POINT,
      positionLeft: 50,
      positionLeftUnit: YGUnit.YGU_PERCENT,
      marginLeft: -130,
      marginLeftUnit: YGUnit.YGU_POINT,
      width: 260,
      widthUnit: YGUnit.YGU_POINT,
      height: 32,
      heightUnit: YGUnit.YGU_POINT,
    })
    UiBackground.create(note, { ...UiBackground.schema.create(), color: Color4.create(0, 0, 0, 0.7) })
  }
  UiText.createOrReplace(note, {
    value: `lump roll ${on ? 'ON' : 'OFF'}  (Shift+4)`,
    fontSize: 18,
    color: on ? Color4.Green() : Color4.Yellow(),
    textAlign: TextAlignMode.TAM_MIDDLE_CENTER,
  })
  noteLeft = NOTE_SECONDS
}

function lumpRollToggle(dt: number) {
  if (inputSystem.isTriggered(TOGGLE, PointerEventType.PET_DOWN) && inputSystem.isPressed(InputAction.IA_MODIFIER)) {
    setLumpRoll(!on)
    console.log(`lump roll ${on ? 'on' : 'off'}`)
    showNote()
  }
  if (note === undefined) return
  noteLeft -= dt
  if (noteLeft > 0) return
  engine.removeEntity(note)
  note = undefined
}

export function initLumpRollToggle() {
  engine.addSystem(lumpRollToggle)
}
