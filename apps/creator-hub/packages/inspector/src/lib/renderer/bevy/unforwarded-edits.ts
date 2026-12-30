import { isLoadingScene } from '../../sdk/connect-stream';
import { isStaged } from '../../sdk/stage';
import type { BevySceneContext } from './BevySceneContext';

const ASSET_PACKS = 'asset-packs::';

/**
 * Tells of each edit of a script or a smart item component. The scene that is loaded never gets
 * those: the forward bridge sends only what the engine itself has a name for. Placeholder is left
 * out, since only the editor reads it.
 */
export function watchUnforwardedEdits(
  context: Pick<BevySceneContext, 'engine' | 'editorComponents' | 'onChange'>,
  onEdit: () => void,
): () => void {
  const placeholder = context.editorComponents.Placeholder.componentName;
  const values = new Map<string, string>();
  return context.onChange((entity, _op, component, value) => {
    const name = component?.componentName;
    if (!name?.startsWith(ASSET_PACKS) || name === placeholder || isStaged(entity)) return;
    const key = `${entity} ${name}`;
    const previous = values.get(key);
    const current = value === undefined ? undefined : JSON.stringify(value);
    if (current === previous) return;
    if (current === undefined) values.delete(key);
    else values.set(key, current);
    if (!isLoadingScene(context.engine)) onEdit();
  });
}
