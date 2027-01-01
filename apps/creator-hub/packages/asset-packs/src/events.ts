import type { Emitter } from './emitter';
import { createEmitter } from './emitter';
import type { Entity } from '@dcl/ecs';
import type { ActionPayload, ActionType, TriggerType } from './definitions';

const triggers = new Map<Entity, Emitter<Record<TriggerType, void>>>();

const actions = new Map<Entity, Emitter<Record<string, ActionPayload<ActionType>>>>();

export const hasEvents = (entity: Entity) => triggers.has(entity) || actions.has(entity);

export function forgetEvents(entity: Entity) {
  triggers.delete(entity);
  actions.delete(entity);
}

export function getTriggerEvents(entity: Entity) {
  if (!triggers.has(entity)) {
    triggers.set(entity, createEmitter());
  }
  return triggers.get(entity)!;
}

export function getActionEvents(entity: Entity) {
  if (!actions.has(entity)) {
    actions.set(entity, createEmitter());
  }
  return actions.get(entity)!;
}
