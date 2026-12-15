import { Engine } from '@babylonjs/core/Engines/engine';
import { Scene } from '@babylonjs/core/scene';
import { SceneLoader } from '@babylonjs/core/Loading/sceneLoader';
import { BodyShape, EmoteCategory, WearableCategory } from '@dcl/schemas';
import type { EmoteWithBlobs, WearableWithBlobs } from '@dcl/schemas';
import '@babylonjs/loaders/glTF';

import { isEmoteContainer } from './emote';

export function toWearableWithBlobs(
  file: File,
  resources: File[] = [],
  category: WearableCategory = WearableCategory.HAT,
): WearableWithBlobs {
  return {
    id: file.name,
    name: '',
    description: '',
    image: '',
    thumbnail: '',
    i18n: [],
    data: {
      category,
      hides: [],
      replaces: [],
      tags: [],
      representations: [
        {
          bodyShapes: [BodyShape.MALE, BodyShape.FEMALE],
          mainFile: file.name,
          contents: [
            {
              key: file.name,
              blob: file,
            },
            ...resources.map(resource => ({
              key: resource.name,
              blob: resource,
            })),
          ],
          overrideHides: [],
          overrideReplaces: [],
        },
      ],
    },
  };
}

export function toEmoteWithBlobs(file: File, resources: File[] = []): EmoteWithBlobs {
  return {
    id: file.name,
    name: file.name,
    description: '',
    image: '',
    thumbnail: '',
    i18n: [],
    emoteDataADR74: {
      category: EmoteCategory.DANCE,
      tags: [],
      representations: [
        {
          bodyShapes: [BodyShape.MALE, BodyShape.FEMALE],
          mainFile: file.name || 'model.glb',
          contents: [
            {
              key: file.name,
              blob: file,
            },
            ...(resources || []).map(resource => ({
              key: resource.name,
              blob: resource,
            })),
          ],
        },
      ],
      loop: false,
    },
  };
}

const DETECTION_TIMEOUT = 30_000;
const MODEL_FILE = /\.(glb|gltf)$/i;

// Detections wait for one another: see `isEmote`.
let detections: Promise<unknown> = Promise.resolve();

/**
 * Whether a file is an emote, by loading it and inspecting its rig.
 *
 * The import dialog awaits one of these per selected file before it renders anything, so a load
 * that never settles would leave the modal permanently empty with nothing logged. The loader has
 * no timeout of its own, so it races one that rejects into the catch below — `false` is the safe
 * default either way, since it only means the file is treated as an ordinary model.
 *
 * Each detection needs a WebGL context of its own, and the browser keeps only a few alive per
 * page: when one more is created it drops the oldest, which is the one a long-lived viewer (the
 * asset explorer's thumbnail generator, the model preview) draws with. So detections run one at a
 * time, each gives its context back as soon as it ends, and a file that is not a model takes none.
 */
export function isEmote(file: File): Promise<boolean> {
  if (!MODEL_FILE.test(file.name)) return Promise.resolve(false);
  const detection = detections.then(() => detectEmote(file));
  detections = detection.catch(() => {});
  return detection;
}

async function detectEmote(file: File): Promise<boolean> {
  const url = URL.createObjectURL(file);
  let engine: Engine | undefined;
  let scene: Scene | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;

  try {
    // Inside the try: `new Engine` throws synchronously when no WebGL context can be created,
    // which would otherwise reject the whole import dialog's detection and leave it empty.
    engine = new Engine(document.createElement('canvas'), false, { loseContextOnDispose: true });
    scene = new Scene(engine);
    const result = await Promise.race([
      SceneLoader.LoadAssetContainerAsync(
        '',
        url,
        scene,
        undefined,
        file.name.endsWith('.gltf') ? '.gltf' : '.glb',
      ),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`Timed out after ${DETECTION_TIMEOUT}ms`)),
          DETECTION_TIMEOUT,
        );
      }),
    ]);

    return isEmoteContainer(result);
  } catch (err) {
    console.error('Error checking if file is emote:', err);
    return false;
  } finally {
    clearTimeout(timeout);
    URL.revokeObjectURL(url);
    scene?.dispose();
    engine?.dispose();
  }
}
