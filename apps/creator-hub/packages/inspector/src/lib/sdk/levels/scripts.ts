import type { IEngine } from '@dcl/ecs';

import type { DataLayerRpcClient } from '../../data-layer/types';
import type { EditorComponents } from '../components';
import { EditorComponentNames } from '../components';
import type { ScriptLayout } from '../script-params';
import { getScriptParams, mergeLayout, parseLayout } from '../script-params';
import { isEqual } from '../smart-item-updates/merge';

const getScripts = (engine: IEngine) =>
  engine.getComponent(EditorComponentNames.Script) as EditorComponents['Script'];

/** The inputs that the scripts named in `engines` have now, by the path of the script. */
export async function readInputs(
  dataLayer: Pick<DataLayerRpcClient, 'getFilesList'>,
  engines: readonly IEngine[],
): Promise<Map<string, ScriptLayout>> {
  const paths = new Set(
    engines.flatMap(engine =>
      [...engine.getEntitiesWith(getScripts(engine))].flatMap(([, { value }]) =>
        value.map(({ path }) => path),
      ),
    ),
  );
  if (!paths.size) return new Map();
  const { files } = await dataLayer.getFilesList({ paths: [...paths] });
  return new Map(
    files.flatMap(({ path, content, success }): [string, ScriptLayout][] => {
      if (!success) return [];
      const layout = getScriptParams(new TextDecoder().decode(content));
      return layout.error ? [] : [[path, layout]];
    }),
  );
}

const inOrder = (layout: ScriptLayout) => Object.keys(layout.params).join();

/**
 * Gives the scripts the inputs their files have now, with the values they had. A script gets its
 * inputs in their order, so a copy made with old ones would mix them up.
 */
export function refreshInputs(engine: IEngine, inputs: Map<string, ScriptLayout>): boolean {
  const Script = getScripts(engine);
  let hasChanged = false;
  for (const [entity, { value }] of [...engine.getEntitiesWith(Script)]) {
    const scripts = value.map(script => {
      const source = inputs.get(script.path);
      if (!source) return script;
      const current = parseLayout(script.layout) ?? { params: {} };
      const layout = JSON.parse(JSON.stringify(mergeLayout(source, current))) as ScriptLayout;
      if (isEqual(layout, current) && inOrder(layout) === inOrder(current)) return script;
      hasChanged = true;
      return { ...script, layout: JSON.stringify(layout) };
    });
    if (scripts.some((script, index) => script !== value[index])) {
      Script.createOrReplace(entity, { value: scripts });
    }
  }
  return hasChanged;
}
