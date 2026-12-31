/**
 * What the SDK's loader of levels, which knows nothing of smart items, needs to know of them: how
 * each copy of a level gets references and ids of its own, and what to forget when one goes.
 */

import type { ComponentDefinition, Entity } from '@dcl/ecs';
import { forgetActions } from './actions';
import { forgetCounterBar } from './counter-bar';
import type { Script, Triggers } from './definitions';
import { ComponentName } from './enums';
import { forgetEvents, hasEvents } from './events';
import { remapTriggerActionRefs, requiresId } from './mapping';
import { mapEntityReferences, readScriptInputs } from './references';
import { forgetTimers } from './timer';
import { followMap } from './transform';
import { forgetTriggers } from './triggers';

/** Entities below this one are the scene's root, the player and others that every scene has. */
const FIRST_PART = 512;

type PartValue = { component: string; value: unknown };
type Copy = {
  /** The entity that a part is in this copy. */
  toEntity(part: number): Entity | undefined;
  /** The id that an id of the level is in this copy. */
  toId(id: number): number;
};

/** Reads what the values of a level refer to. Answers with what gives a copy its own values. */
function read(values: Iterable<PartValue>) {
  const ids = new Set<number>();
  const scripts: Script[] = [];
  for (const { component, value } of values) {
    if (component === ComponentName.SCRIPT) scripts.push(value as Script);
    if (requiresId({ componentName: component })) ids.add((value as { id: number }).id);
  }
  const methods = readScriptInputs(() => scripts);

  return ({ toEntity, toId }: Copy) => {
    // A part that is destroyed already is nothing to refer to
    const mapPart = (entity: Entity) =>
      entity < FIRST_PART ? undefined : (toEntity(entity) ?? (0 as Entity));
    const resolve = (id: number) => (ids.has(id) ? toId(id) : undefined);

    // The value is the copy's own already, and can be changed
    return (component: ComponentDefinition<unknown>, value: unknown): unknown => {
      const mapped = mapEntityReferences(component, value, mapPart, methods);
      if (requiresId(component)) {
        const own = mapped as { id: number };
        return { ...own, id: toId(own.id) };
      }
      if (component.componentName === ComponentName.TRIGGERS) {
        remapTriggerActionRefs((mapped as Triggers).value, { resolve });
      }
      return mapped;
    };
  };
}

export const levelParts = {
  scriptComponent: ComponentName.SCRIPT,
  read,
  /** Whether anything is kept of the entity, which has to be told when it goes. */
  isKept: hasEvents,
  /** Stops everything the entity does, and forgets it. */
  forget(entity: Entity) {
    forgetTimers(entity);
    forgetTriggers(entity);
    forgetActions(entity);
    forgetEvents(entity);
    forgetCounterBar(entity);
    followMap.delete(entity);
  },
};
