import type { Entity, IEngine } from '@dcl/ecs';

import type { EditorComponents } from '../components';
import { EditorComponentNames } from '../components';
import { parseLayout } from '../script-params';

/** Something in the scene that runs an action of an entity: a trigger, or a setting of a script. */
export type ActionReference = { from: Entity; to: Entity; action: string };

type Collect = (to: unknown, action: unknown) => void;

/** Finds `{ entity, action }` (and Admin Tools' `{ entity, defaultAction }`) at any depth. */
function walk(value: unknown, collect: Collect): void {
  if (Array.isArray(value)) {
    for (const item of value) walk(item, collect);
  } else if (typeof value === 'object' && value !== null) {
    const { entity, action, defaultAction } = value as Record<string, unknown>;
    if (entity) collect(entity, action ?? defaultAction);
    for (const item of Object.values(value)) walk(item, collect);
  }
}

export function collectActionReferences(engine: IEngine): ActionReference[] {
  const { Triggers, Actions, Script, AdminTools } = {
    Triggers: engine.getComponent(EditorComponentNames.Triggers) as EditorComponents['Triggers'],
    Actions: engine.getComponent(EditorComponentNames.Actions) as EditorComponents['Actions'],
    Script: engine.getComponent(EditorComponentNames.Script) as EditorComponents['Script'],
    AdminTools: engine.getComponent(
      EditorComponentNames.AdminTools,
    ) as EditorComponents['AdminTools'],
  };
  const owners = new Map([...engine.getEntitiesWith(Actions)].map(([to, { id }]) => [id, to]));
  const references: ActionReference[] = [];
  const collectFrom =
    (from: Entity): Collect =>
    (to, action) => {
      if (typeof to === 'number' && typeof action === 'string' && action) {
        references.push({ from, to: to as Entity, action });
      }
    };

  for (const [from, { value }] of engine.getEntitiesWith(Triggers)) {
    for (const { id, name } of value.flatMap(trigger => trigger.actions)) {
      collectFrom(from)(id === undefined ? undefined : owners.get(id), name);
    }
  }
  for (const [from, { value }] of engine.getEntitiesWith(Script)) {
    for (const { layout } of value) {
      const params = parseLayout(layout)?.params ?? {};
      walk(
        Object.values(params).map(param => param.value),
        collectFrom(from),
      );
    }
  }
  for (const [from, value] of engine.getEntitiesWith(AdminTools)) {
    walk(value, collectFrom(from));
  }
  return references;
}
