import { useEffect, useMemo, useState } from 'react';

import { getDataLayerInterface } from '../../redux/data-layer';
import type { RiggedModel } from '../../lib/logic/wearable-models';
import { getWearableCandidates } from '../../lib/logic/wearable-models';
import { detectRiggedModel, onRiggedModelsForgotten } from '../../lib/logic/rigged-model-cache';

/** A byte range of a scene file, read through the data layer. */
async function readFromDataLayer(path: string, offset: number, length: number) {
  const dataLayer = getDataLayerInterface();
  // Thrown, not answered, so the file is asked again once the data layer connects.
  if (!dataLayer) throw new Error('The data layer is not connected');
  const { content } = await dataLayer.getFile({ path, offset, length });
  return content;
}

/**
 * The models among `paths` that are rigged wearables without a `name_category.glb` name, keyed by
 * path. Only the header and JSON chunk of each file are read, once until the file changes, and at
 * most `MAX_INSPECTED_MODELS` files per list; the map fills in as the reads finish.
 */
export function useRiggedWearableModels(
  paths: readonly string[],
): ReadonlyMap<string, RiggedModel> {
  const key = paths.join('\n');
  const candidates = useMemo(() => getWearableCandidates(paths), [key]);
  const [found, setFound] = useState<ReadonlyMap<string, RiggedModel>>(new Map());
  // Bumped when files change, so the effect below asks again about the ones that did. What was
  // found stays shown until the new answer replaces it.
  const [generation, setGeneration] = useState(0);

  useEffect(() => onRiggedModelsForgotten(() => setGeneration(previous => previous + 1)), []);

  useEffect(() => {
    let current = true;
    for (const path of candidates) {
      void detectRiggedModel(path, readFromDataLayer).then(model => {
        if (!current) return;
        setFound(previous => {
          if (previous.get(path) === model) return previous;
          const next = new Map(previous);
          if (model) next.set(path, model);
          else next.delete(path);
          return next;
        });
      });
    }
    return () => {
      current = false;
    };
  }, [candidates, generation]);

  return useMemo(() => {
    const present = new Map<string, RiggedModel>();
    for (const path of candidates) {
      const model = found.get(path);
      if (model) present.set(path, model);
    }
    return present;
  }, [candidates, found]);
}
