import type { IEngine } from '@dcl/ecs';

import type { EditorComponents } from './components';
import { EditorComponentNames } from './components';
import { toNode, withRootNode } from './nodes';
import { ROOT } from './tree';

const SYSTEM = 'editor-repair-nodes-root';

/**
 * Once the scene has loaded, give its Nodes an entry for the root if it lacks one, so the
 * tree lists the scene's entities again and new ones join it. Older data-layer hosts (the
 * one `@dcl/sdk-commands` bundles) do not repair this themselves.
 */
export function repairNodesRootOnLoad(engine: IEngine, onRepaired: () => void): void {
  engine.addSystem(
    () => {
      const Nodes = engine.getComponentOrNull(EditorComponentNames.Nodes) as
        | EditorComponents['Nodes']
        | null;
      const value = Nodes?.getOrNull(engine.RootEntity)?.value;
      // Nothing loaded yet: the host sends the scene after the engine starts.
      if (!Nodes || !value?.length) return;
      engine.removeSystem(SYSTEM);
      if (value.some(node => node.entity === ROOT)) return;
      Nodes.createOrReplace(engine.RootEntity, { value: withRootNode(value).map(toNode) });
      setTimeout(onRepaired, 0);
    },
    undefined,
    SYSTEM,
  );
}
