// vfx-ab: a temporary switch between the locomotion effects' points and their alternatives on trial, removed before
// merge with every line that names it. Key 1 (IA_ACTION_3) switches the air jump's ring between points and a texture,
// key 2 (IA_ACTION_4) the glider's wind between points and ribbons; each switch logs the state to the scene log. Both
// variants are built at start and wait stopped; the points play until a key switches.
import { engine, InputAction, inputSystem, PointerEventType } from '@dcl/sdk/ecs'
import type { Emitter, Wind } from './locomotion-vfx'

export const vfxAb = { ring: 'points' as 'points' | 'texture', wind: 'points' as 'points' | 'ribbons' }

// The ring the switch picks: both pools advance every tick, the picked one plays the bursts.
export class AbEmitter implements Emitter {
  constructor(private readonly points: Emitter, private readonly texture: Emitter) {}

  tick(now: number) {
    this.points.tick(now);
    this.texture.tick(now);
  }

  burst(now: number): boolean {
    return (vfxAb.ring === 'texture' ? this.texture : this.points).burst(now);
  }
}

// The wind the switch picks: it gets the glide, the other one a stop, so it winds down.
export class AbWind implements Wind {
  constructor(private readonly points: Wind, private readonly ribbons: Wind) {}

  update(now: number, gliding: boolean, horizontalSpeed: number) {
    const ribbons = vfxAb.wind === 'ribbons';
    this.points.update(now, gliding && !ribbons, horizontalSpeed);
    this.ribbons.update(now, gliding && ribbons, horizontalSpeed);
  }
}

export function initVfxAb() {
  console.log(`vfx-ab ring=${vfxAb.ring} wind=${vfxAb.wind} (keys 1 and 2 switch them)`);
  engine.addSystem(() => {
    const ring = inputSystem.isTriggered(InputAction.IA_ACTION_3, PointerEventType.PET_DOWN);
    const wind = inputSystem.isTriggered(InputAction.IA_ACTION_4, PointerEventType.PET_DOWN);
    if (ring) vfxAb.ring = vfxAb.ring === 'points' ? 'texture' : 'points';
    if (wind) vfxAb.wind = vfxAb.wind === 'points' ? 'ribbons' : 'points';
    if (ring || wind) console.log(`vfx-ab ring=${vfxAb.ring} wind=${vfxAb.wind}`);
  });
}
