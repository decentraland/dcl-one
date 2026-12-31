import type { Entity, PBAnimationState, PBAnimator } from '@dcl/ecs';

import type { SdkContextValue } from '../../../lib/sdk/context';
import type { RendererAnimation } from '../../../lib/renderer/types';

export function fromNumber(value: string | number, mul: number = 100) {
  return Number(value) * mul;
}

export function toNumber(value: string | number, div: number = 100) {
  return Number(value) / div;
}

export function isValidWeight(weight: string | undefined): boolean {
  const value = (weight ?? '').toString();
  return !isNaN(parseFloat(value)) && parseFloat(value) >= 0 && parseFloat(value) <= 1;
}

export function isValidSpeed(speed: string | undefined): boolean {
  const value = (speed ?? '').toString();
  return !isNaN(parseFloat(value)) && parseFloat(value) >= 0 && parseFloat(value) <= 200;
}

// Build animation states from the renderer's clips, honoring any GLTF-authored
// playback values the renderer reports and falling back to the inspector
// defaults (weight 1, not playing, speed 1, no loop) for anything omitted.
// A reported weight outside [0, 1] (e.g. Babylon's -1 "unset" sentinel) is
// treated as unset too, so a fresh Animator never starts out invalid.
export function mapAnimationsToStates(animations: RendererAnimation[]): PBAnimationState[] {
  return animations.map(({ name, weight, speed, loop, playing }) => ({
    weight: weight !== undefined && weight >= 0 && weight <= 1 ? weight : 1,
    clip: name,
    playing: playing ?? false,
    speed: speed ?? 1,
    loop: loop ?? false,
    shouldReset: false,
  }));
}

/**
 * The states that the panel shows: one for each clip of the model, as `states` has it. A clip that
 * the Animator doesn't name stands still, and one that the model doesn't have is left out. With no
 * Animator (`null`) the scene plays the first clip in a loop.
 */
export function getShownStates(
  states: PBAnimationState[] | null,
  animations: RendererAnimation[],
): PBAnimationState[] {
  if (!animations.length) return states ?? [];
  return mapAnimationsToStates(animations).map((state, index) => {
    if (!states) return { ...state, playing: index === 0, loop: index === 0 || state.loop };
    return states.find($ => $.clip === state.clip) ?? { ...state, playing: false };
  });
}

/**
 * Gives an item that was just placed an Animator, so its model stands still until an animation is
 * chosen. It does nothing for a model without animations or an item that has an Animator. It never
 * rejects: the item is already placed, and without an Animator it only plays its first animation.
 */
export async function addAnimatorToPlaced(sdk: SdkContextValue, entity: Entity): Promise<void> {
  try {
    const { Animator, GltfContainer } = sdk.components;
    if (!GltfContainer.has(entity) || Animator.has(entity)) return;
    const animations = await sdk.renderer.getEntityAnimations(entity);
    if (!animations.length || !GltfContainer.has(entity) || Animator.has(entity)) return;
    await initializeAnimatorComponent(sdk, entity, animations);
  } catch (error) {
    console.warn('Failed to add the Animator of a placed item:', error);
  }
}

export async function initializeAnimatorComponent(
  sdk: SdkContextValue,
  entity: Entity,
  animations: RendererAnimation[],
): Promise<PBAnimator> {
  const states = mapAnimationsToStates(animations);
  const value: PBAnimator = { states };
  const { Animator } = sdk.components;

  try {
    sdk.operations.addComponent(entity, Animator.componentId);
    sdk.operations.updateValue(Animator, entity, value);
    await sdk.operations.dispatch();
  } catch (error) {
    console.warn('Failed to initialize animator component:', error);
    throw error;
  }

  return value;
}
