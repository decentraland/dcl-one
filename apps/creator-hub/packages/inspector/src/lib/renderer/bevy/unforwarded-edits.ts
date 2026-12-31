import type { ComponentDefinition, Entity } from '@dcl/ecs';
import { CrdtMessageType } from '@dcl/ecs';

import { isLoadingScene } from '../../sdk/connect-stream';
import { isStaged } from '../../sdk/stage';
import type { BevySceneContext } from './BevySceneContext';
import { isForwarded } from './forward-edits';

/** What only the editor reads: its own data, and the model it draws for an item that has none. */
const isEditorOnly = (componentName: string, placeholder: string) =>
  componentName.startsWith('inspector::') || componentName === placeholder;

/**
 * Tells of each edit that the loaded scene needs but never gets: one of a component that the scene
 * reads and the forward bridge doesn't send. Those are the scripts and smart items, and what the
 * SDK reads for clicks, tweens, tags and multiplayer.
 *
 * The forward bridge sends a Name only with a new entity, so a rename is such an edit too.
 *
 * An entity that is deleted loses its components one by one, its Name among them. That is no edit
 * of this kind: the forward bridge deletes the entity in the loaded scene, with all it had.
 */
export function watchUnforwardedEdits(
  context: Pick<BevySceneContext, 'engine' | 'editorComponents' | 'Name' | 'onChange'>,
  onEdit: (entity: Entity, component: ComponentDefinition<unknown>) => void,
): () => void {
  const placeholder = context.editorComponents.Placeholder.componentName;
  const values = new Map<string, string>();
  let deleted = new Set<Entity>();
  let stripped: Parameters<typeof onEdit>[] = [];

  // The changes of a message are all reported before this runs, in the order of the components.
  const tellOfStripped = () => {
    const taken = stripped.filter(([entity]) => !deleted.has(entity));
    deleted = new Set();
    stripped = [];
    for (const [entity, component] of taken) onEdit(entity, component);
  };

  return context.onChange((entity, op, component, value) => {
    if (!component) return;
    const name = component.componentName;
    if (isForwarded(name) || isEditorOnly(name, placeholder) || isStaged(entity)) return;
    const key = `${entity} ${name}`;
    const isName = name === context.Name.componentName;
    if (op === CrdtMessageType.DELETE_COMPONENT && isName) {
      values.delete(key);
      deleted.add(entity);
      if (deleted.size === 1 && stripped.length === 0) queueMicrotask(tellOfStripped);
      return;
    }
    const previous = values.get(key);
    const current = value === undefined ? undefined : JSON.stringify(value);
    if (current === previous) return;
    if (current === undefined) values.delete(key);
    else values.set(key, current);
    if (isLoadingScene(context.engine) || (isName && previous === undefined)) return;
    if (current !== undefined) return onEdit(entity, component);
    if (deleted.size === 0 && stripped.length === 0) queueMicrotask(tellOfStripped);
    stripped.push([entity, component]);
  });
}
