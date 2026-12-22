import type { Entity } from '@dcl/ecs';
import { ActionType, TriggerType } from '@dcl/asset-packs';

import { CoreComponents, EditorComponentNames } from '../components';
import type { ScriptLayout } from '../script-params';
import type { EntityValues } from './composite';
import { isEqual } from './merge';

/** The components that items ran on before they had a script, which the script replaces. */
export const LEGACY_WIRING: readonly string[] = [
  EditorComponentNames.Triggers,
  EditorComponentNames.Actions,
  EditorComponentNames.Config,
  CoreComponents.POINTER_EVENTS,
];

type Action = { name: string; type: string; jsonPayload: unknown };
type Trigger = {
  type: string;
  conditions?: unknown[];
  actions: { id?: string | number; name?: string }[];
};
type PointerEvent = { eventInfo?: { button?: number; hoverText?: string; maxDistance?: number } };

const listOf = <T>(values: EntityValues | null, name: string, key = 'value'): T[] =>
  (values?.get(name) as Record<string, T[]> | undefined)?.[key] ?? [];

const CLICK_TRIGGERS: readonly string[] = [TriggerType.ON_CLICK, TriggerType.ON_INPUT_ACTION];

/**
 * The settings for the new script that make an item do what its triggers and actions did, or null
 * when the script has no place for some of what the creator set up.
 *
 * `ownId` is what triggers name the item's own actions by, and `ownerOf` the entity that has the
 * actions with another id.
 */
export function convertWiring(
  base: EntityValues | null,
  mine: EntityValues,
  layout: ScriptLayout,
  folder: string,
  ownId: string,
  ownerOf: (id: number) => Entity | undefined,
): Record<string, unknown> | null {
  const { params } = layout;
  const settings: Record<string, unknown> = {};
  const set = (name: string, value: unknown) => {
    if (!(name in params) || value === undefined) return false;
    settings[name] = value;
    return true;
  };

  const actions = listOf<Action>(mine, EditorComponentNames.Actions);
  const defaults = listOf<Action>(base, EditorComponentNames.Actions);
  const ownActions = (values: EntityValues | null, entries: Action[]) =>
    listOf<Trigger>(values, EditorComponentNames.Triggers)
      .flatMap(trigger => trigger.actions)
      .filter(({ id }) => id === ownId)
      .flatMap(({ name }) => entries.filter(action => action.name === name));

  const convertOwn = (action: Action): boolean => {
    const original = defaults.find(({ name }) => name === action.name);
    // What the item did by default, its script does.
    if (original && isEqual(action, original)) return true;
    const payload = (action.jsonPayload ?? {}) as Record<string, unknown>;
    const before = original?.type === action.type ? (original.jsonPayload as object) : {};
    const onlyChanges = (...keys: string[]) =>
      !original || isEqual({ ...payload, ...pick(before, keys) }, before);
    switch (action.type) {
      case ActionType.OPEN_LINK:
        return set('url', payload.url);
      case ActionType.TELEPORT_PLAYER:
        return (
          (!payload.realm || set('world', payload.realm)) &&
          set('x', payload.x ?? 0) &&
          set('y', payload.y ?? 0)
        );
      case ActionType.PLAY_ANIMATION:
        return onlyChanges('animation') && set('animation', payload.animation);
      case ActionType.PLAY_SOUND: {
        const { src } = payload;
        if (typeof src !== 'string' || !src.startsWith(`${folder}/`)) return false;
        return onlyChanges('src') && set('sound', src.slice(folder.length + 1));
      }
      default:
        return false;
    }
  };

  const actionParams = Object.keys(params).filter(name => params[name].type === 'action');
  for (const trigger of listOf<Trigger>(mine, EditorComponentNames.Triggers)) {
    if (!trigger.actions.length) continue;
    if (!CLICK_TRIGGERS.includes(trigger.type) || trigger.conditions?.length) return null;
    for (const { id, name } of trigger.actions) {
      if (id === undefined || !name) continue;
      if (id === ownId) {
        const own = actions.find(action => action.name === name);
        if (own && !convertOwn(own)) return null;
        continue;
      }
      const entity =
        typeof id === 'number' ? ownerOf(id) : id.replace(/^\{(\d+):.+$/, '{entity:$1}');
      if (entity === undefined) continue; // it already pointed at nothing
      // A script setting runs one action.
      if (actionParams.length !== 1 || actionParams[0] in settings) return null;
      set(actionParams[0], { entity, action: name });
    }
  }

  // The creator took a default sound or animation out of what a click does.
  const kept = ownActions(mine, actions).map(({ type }) => type);
  for (const { type } of ownActions(base, defaults)) {
    if (kept.includes(type)) continue;
    if (type === ActionType.PLAY_SOUND) set('sound', '');
    if (type === ActionType.PLAY_ANIMATION) set('animation', '');
  }

  const eventsOf = (values: EntityValues | null) =>
    listOf<PointerEvent>(values, CoreComponents.POINTER_EVENTS, 'pointerEvents');
  const events = eventsOf(mine);
  if (events.length > 1) return null;
  const info = events[0]?.eventInfo ?? {};
  const before = eventsOf(base)[0]?.eventInfo ?? {};
  const changed = (key: keyof typeof info) => !!base && !isEqual(info[key], before[key]);
  if (events.length) {
    if (changed('maxDistance')) return null;
    if ((!base || changed('hoverText')) && !set('hoverText', info.hoverText)) return null;
    if ((!base || changed('button')) && !set('inputButton', info.button)) {
      if (changed('button')) return null;
    }
  }
  return settings;
}

function pick(from: object, keys: string[]): Record<string, unknown> {
  return Object.fromEntries(keys.map(key => [key, (from as Record<string, unknown>)[key]]));
}
