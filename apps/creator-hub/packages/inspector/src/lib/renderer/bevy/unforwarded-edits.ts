import type { Entity } from '@dcl/ecs';
import { CrdtMessageType } from '@dcl/ecs';

import { isLoadingScene } from '../../sdk/connect-stream';
import { isStaged } from '../../sdk/stage';
import type { BevySceneContext } from './BevySceneContext';

const ASSET_PACKS = 'asset-packs::';

/**
 * Tells of each edit of a script or a smart item component. The scene that is loaded never gets
 * those: the forward bridge sends only what the engine itself has a name for. Placeholder is left
 * out, since only the editor reads it.
 *
 * An entity that is deleted loses its components one by one, its Name among them. That is no edit
 * of this kind: the forward bridge deletes the entity in the loaded scene, with all it had.
 */
export function watchUnforwardedEdits(
  context: Pick<BevySceneContext, 'engine' | 'editorComponents' | 'Name' | 'onChange'>,
  onEdit: () => void,
): () => void {
  const placeholder = context.editorComponents.Placeholder.componentName;
  const values = new Map<string, string>();
  let deleted = new Set<Entity>();
  let stripped = new Set<Entity>();

  // The changes of a message are all reported before this runs, in the order of the components.
  const tellOfStripped = () => {
    const isEdit = [...stripped].some(entity => !deleted.has(entity));
    deleted = new Set();
    stripped = new Set();
    if (isEdit) onEdit();
  };

  return context.onChange((entity, op, component, value) => {
    const name = component?.componentName;
    if (op === CrdtMessageType.DELETE_COMPONENT && name === context.Name.componentName) {
      deleted.add(entity);
      if (deleted.size === 1 && stripped.size === 0) queueMicrotask(tellOfStripped);
      return;
    }
    if (!name?.startsWith(ASSET_PACKS) || name === placeholder || isStaged(entity)) return;
    const key = `${entity} ${name}`;
    const previous = values.get(key);
    const current = value === undefined ? undefined : JSON.stringify(value);
    if (current === previous) return;
    if (current === undefined) values.delete(key);
    else values.set(key, current);
    if (isLoadingScene(context.engine)) return;
    if (current !== undefined) return onEdit();
    if (deleted.size === 0 && stripped.size === 0) queueMicrotask(tellOfStripped);
    stripped.add(entity);
  });
}
