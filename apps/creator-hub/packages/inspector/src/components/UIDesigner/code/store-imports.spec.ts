import { parseSync } from 'oxc-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setStorage } from '../../../lib/data-layer/client/storage';
import { createInMemoryStorage } from '../../../lib/logic/storage/in-memory';
import type { Storage } from '../../../lib/logic/storage/types';
import { resolveModuleCandidates } from './imports';
import { addInteractionStates, addPlatformVariant, spliceInsertComponent } from './store';
import { refreshRoots, selectRootFile, state, UI_INTERACTION, UI_PLATFORM } from './store-core';

vi.mock('../../../lib/logic/code-parser', () => ({
  getCodeParser: () => ({
    parse: async (filename: string, source: string) => {
      const { program, comments, errors } = parseSync(filename, source);
      return { program, comments, errors };
    },
  }),
}));

const component = (name: string) => `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'

export const ${name} = () => <UiEntity uiTransform={{ width: 300 }} />
`;

const ROOT = 'src/ui/MainUI.tsx';

let storage: Storage;

const read = async (path: string) =>
  new TextDecoder().decode((await storage.readFile(path)) as unknown as Uint8Array);

/** The scene file a relative import in `from` names, as the bundler would resolve it. */
const resolved = async (from: string, name: string) => {
  const spec = new RegExp(`import \\{[^}]*\\b${name}\\b[^}]*\\} from '([^']+)'`).exec(
    await read(from),
  )?.[1];
  if (!spec) return undefined;
  for (const candidate of resolveModuleCandidates(from, spec) ?? []) {
    if (await storage.exists(candidate)) return candidate;
  }
  return `unresolved: ${spec}`;
};

const open = async (filename: string) => {
  await storage.writeFile(ROOT, new TextEncoder().encode(component('MainUI')) as unknown as Buffer);
  if (filename !== ROOT) {
    await storage.writeFile(
      filename,
      new TextEncoder().encode(component('Hud')) as unknown as Buffer,
    );
  }
  await refreshRoots();
  await selectRootFile(filename);
  return state.parsed!.root.entity as unknown as number;
};

beforeEach(() => {
  storage = createInMemoryStorage();
  setStorage(storage);
});

afterEach(() => setStorage(undefined as unknown as Storage));

describe.each(['src/client/ui/Hud.tsx', 'src/ui.tsx', 'src/Hud.tsx', 'src/ui/widgets/Hud.tsx'])(
  'when the open file is %s',
  filename => {
    it('should import the interaction helper by a path that resolves from that file', async () => {
      await addInteractionStates(await open(filename));

      expect(await resolved(filename, 'useInteraction')).toBe(UI_INTERACTION);
    });

    it('should import the platform helper by a path that resolves from that file', async () => {
      await addPlatformVariant(await open(filename));

      expect(await resolved(filename, 'usePlatform')).toBe(UI_PLATFORM);
    });

    it('should import a GUI dropped on the canvas by a path that resolves from that file', async () => {
      await spliceInsertComponent(await open(filename), 'MainUI');

      expect(await resolved(filename, 'MainUI')).toBe(ROOT);
    });
  },
);

describe('when the open file is a root in src/ui', () => {
  it('should keep importing the helpers as siblings', async () => {
    await addInteractionStates(await open(ROOT));

    expect(await read(ROOT)).toContain("import { useInteraction } from './interaction'");
  });
});
