import type { ToolContext } from '../types';
import type { ToolDataLayer } from '../context';
import { createToolContext } from '../context';
import { bakeBlock } from './block';
import { levelTool } from './index';
import { boxSolid } from './solid';
import { staleLevelFiles } from './stale';
import { plainMaterial } from './surface';

const hash = (n: number) => n.toString(16).padStart(16, '0');
const block = (n: number) => `assets/level/block-${hash(n)}.glb`;
const texture = `assets/level/brick-${hash(9)}.jpg`;
const textured = bakeBlock({
  shapes: [{ solid: boxSolid({ x: 1, y: 1, z: 1 }, 'm') }],
  materials: { m: plainMaterial('#ffffff', texture.split('/').pop()) },
});

const filesOf = (entries: Record<string, string | Uint8Array | null>): ToolContext['files'] =>
  createToolContext({
    manifest: levelTool.manifest,
    engine: {} as any,
    operations: {} as any,
    surface: null,
    dataLayer: {
      getFilesSizes: async ({ path }: { path: string }) => ({
        files: Object.keys(entries)
          .filter(p => p.startsWith(path))
          .map(p => ({ path: p })),
      }),
      getFile: async ({ path }: { path: string }) => {
        const content = entries[path];
        if (content === null || content === undefined) throw new Error('ENOENT');
        return {
          content: typeof content === 'string' ? new TextEncoder().encode(content) : content,
        };
      },
    } as unknown as ToolDataLayer,
  }).files;

describe('when looking for block files nothing shows', () => {
  const scene = {
    'src/index.ts': `spawn('${block(2)}')`,
    'custom/item/composite.json': `{"src":"{assetPath}/block-${hash(3)}.glb"}`,
    'assets/scene/main.composite': '{}',
    'bin/index.js': block(4),
    'assets/level/notes.glb': '',
    [block(1)]: textured,
    [block(2)]: textured,
    [block(3)]: textured,
    [block(4)]: textured,
    [texture]: '',
  };

  it('should keep what an entity, the code or a custom item names, and their textures', async () => {
    expect(await staleLevelFiles(filesOf(scene), [block(1)])).toEqual([block(4)]);
  });

  it('should drop a texture with the last block that shows it', async () => {
    const files = filesOf({ 'src/index.ts': '', [block(1)]: textured, [texture]: '' });
    expect(await staleLevelFiles(files, [])).toEqual([block(1), texture]);
  });

  it('should find nothing when a file can’t be read or the code is not listed', async () => {
    expect(await staleLevelFiles(filesOf({ ...scene, 'src/a.ts': null }), [])).toEqual([]);
    expect(await staleLevelFiles(filesOf({ [block(1)]: textured }), [])).toEqual([]);
  });
});
