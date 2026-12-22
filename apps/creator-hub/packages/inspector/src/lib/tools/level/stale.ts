import type { ToolContext } from '../types';
import { LEVEL_DIR, isLevelFile, modelTextures } from './block';

export const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1);

/**
 * Block files nothing shows any more: not an entity (`shown`), nor any code, composite or
 * custom item that names one. A texture stays while a model that stays shows it. Empty whenever
 * something can't be read, since a deleted file is gone for good.
 */
export async function staleLevelFiles(
  files: Pick<ToolContext['files'], 'list' | 'read' | 'unnamed'>,
  shown: Iterable<string>,
): Promise<string[]> {
  const written = (await files.list(LEVEL_DIR)).filter(isLevelFile);
  const kept = new Set(shown);
  const loose = written.filter(path => !kept.has(path));
  if (loose.length === 0) return [];
  const unnamed = new Set(await files.unnamed(loose));
  for (const path of written) {
    if (!path.endsWith('.glb') || unnamed.has(path)) continue;
    const bytes = await files.read(path);
    if (!bytes) return [];
    for (const name of modelTextures(bytes)) unnamed.delete(`${LEVEL_DIR}/${name}`);
  }
  return [...unnamed];
}
