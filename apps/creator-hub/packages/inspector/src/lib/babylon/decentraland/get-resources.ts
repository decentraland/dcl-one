import { NullEngine, Scene } from '@babylonjs/core';
import { future } from '../../utils/future';
import { getDataLayerInterface } from '../../../redux/data-layer';
import { collectDependencies, loadAssetContainer } from './sdkComponents/gltf-container';

// This function takes a path to a gltf or glb file, loads it in Babylon, checks for all the resources loaded by the file, and returns them
export async function getResourcesFromModel(path: string): Promise<Set<string>> {
  const dataLayer = getDataLayerInterface();
  if (!dataLayer) return new Set();

  const base = path.split('/').slice(0, -1).join('/');
  const src = path + '?base=' + encodeURIComponent(base);
  const extension = path.toLowerCase().endsWith('.gltf') ? '.gltf' : '.glb';
  const { content } = await dataLayer.getFile({ path });
  const file = new File([content as BlobPart], src);

  const engine = new NullEngine();
  const scene = new Scene(engine);
  try {
    const dependencies = collectDependencies(scene);
    const load = future<void>();
    loadAssetContainer(
      file,
      scene,
      () => load.resolve(),
      () => {},
      (_scene, message) => load.reject(new Error(`Failed to load ${path}: ${message}`)),
      extension,
      path,
    );
    await load;
    return dependencies;
  } finally {
    // Each load holds the whole parsed model; without this, saving a group of hundreds of
    // models kept every copy alive and could exhaust the renderer's memory.
    scene.dispose();
    engine.dispose();
  }
}

// One distinct model at a time: a group repeats the same file once per entity (a forest of 500
// trees made of 3 models), and loading every entry at once parsed each file hundreds of times.
export async function getResourcesFromModels(paths: string[]): Promise<string[]> {
  const resources = new Set<string>();
  for (const path of new Set(paths)) {
    for (const resource of await getResourcesFromModel(path)) resources.add(resource);
  }
  return Array.from(resources);
}
