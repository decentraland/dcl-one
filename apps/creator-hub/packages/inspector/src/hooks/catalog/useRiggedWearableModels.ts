import { useEffect, useMemo, useState } from 'react';

import { getDataLayerInterface } from '../../redux/data-layer';
import type { RiggedModel } from '../../lib/logic/wearable-models';
import { getWearableCandidates } from '../../lib/logic/wearable-models';
import { detectRiggedModel, onRiggedModelsForgotten } from '../../lib/logic/rigged-model-cache';

const BATCH_MS = 100;

async function readFromDataLayer(path: string, offset: number, length: number) {
  const dataLayer = getDataLayerInterface();
  // Thrown, not answered, so the file is asked again once the data layer connects.
  if (!dataLayer) throw new Error('The data layer is not connected');
  const { content } = await dataLayer.getFile({ path, offset, length });
  return content;
}

/**
 * Rigged wearables among `paths` that lack a `name_category.glb` name, keyed by path.
 * Reads only each file's header and JSON chunk, at most `MAX_INSPECTED_MODELS` per list.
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
    let batch = new Map<string, RiggedModel | undefined>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      timer = undefined;
      const answers = batch;
      batch = new Map();
      setFound(previous => {
        const changed = [...answers].filter(([path, model]) => previous.get(path) !== model);
        if (!changed.length) return previous;
        const next = new Map(previous);
        for (const [path, model] of changed) {
          if (model) next.set(path, model);
          else next.delete(path);
        }
        return next;
      });
    };
    for (const path of candidates) {
      void detectRiggedModel(path, readFromDataLayer).then(model => {
        if (!current) return;
        batch.set(path, model);
        timer ??= setTimeout(flush, BATCH_MS);
      });
    }
    return () => {
      current = false;
      clearTimeout(timer);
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
