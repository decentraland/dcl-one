import { parseSync } from 'oxc-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setStorage } from '../../../lib/data-layer/client/storage';
import { createInMemoryStorage } from '../../../lib/logic/storage/in-memory';
import type { Storage } from '../../../lib/logic/storage/types';
import {
  addBindAction,
  removeRoot,
  renameRoot,
  spliceAddWidget,
  spliceInsertComponent,
} from './store';
import { refreshRoots, refreshUiFiles, selectRootFile, state } from './store-core';

vi.mock('../../../lib/logic/code-parser', () => ({
  getCodeParser: () => ({
    parse: async (filename: string, source: string) => {
      const { program, comments, errors } = parseSync(filename, source);
      return { program, comments, errors };
    },
  }),
}));

const component = (name: string, from = '@dcl/sdk/react-ecs') =>
  `import ReactEcs, { UiEntity } from '${from}'

export const ${name} = () => <UiEntity uiTransform={{ width: 300 }} />
`;

const PANEL = 'src/client/ui/Panel.tsx';
const HUD = 'src/ui/Hud.tsx';

let storage: Storage;

const write = (path: string, text: string) =>
  storage.writeFile(path, new TextEncoder().encode(text) as unknown as Buffer);
const read = async (path: string) =>
  new TextDecoder().decode((await storage.readFile(path)) as unknown as Uint8Array);
const errorsIn = async (path: string) => parseSync(path, await read(path)).errors;

const open = async (filename: string) => {
  await refreshRoots();
  await refreshUiFiles();
  await selectRootFile(filename);
  return state.parsed!.root.entity as unknown as number;
};

beforeEach(() => {
  storage = createInMemoryStorage();
  setStorage(storage);
});

afterEach(() => setStorage(undefined as unknown as Storage));

describe('when adding an event in a UI file outside the roots', () => {
  it('should declare the UiAction type and the props parameter the action uses', async () => {
    await write(PANEL, component('Panel'));
    await open(PANEL);

    await addBindAction('onOpen');
    const source = await read(PANEL);

    expect(source).toContain('function onOpen({ state, props, value }: UiAction) {}');
    expect(source).toContain('props: Parameters<typeof Panel>[0]');
    expect(source).toMatch(/export const Panel = \(props[^)]*\) =>/);
    expect(await errorsIn(PANEL)).toEqual([]);
  });
});

describe('when adding a widget to a file that imports @dcl/react-ecs itself', () => {
  it('should import the widget from that same module', async () => {
    await write(PANEL, component('Panel', '@dcl/react-ecs'));

    await spliceAddWidget(await open(PANEL), 'inside', 'Label');
    const source = await read(PANEL);

    expect(source).toContain("import ReactEcs, { UiEntity, Label } from '@dcl/react-ecs'");
    expect(source).not.toContain('@dcl/sdk/react-ecs');
  });

  it('should not import again a name the file already has', async () => {
    await write(
      PANEL,
      `import ReactEcs, { UiEntity } from '@dcl/react-ecs'
import { Label } from '@dcl/sdk/react-ecs'

export const Panel = () => <UiEntity uiTransform={{ width: 300 }} />
`,
    );

    await spliceAddWidget(await open(PANEL), 'inside', 'Label');

    expect((await read(PANEL)).match(/\bLabel\b[^<\n]*from/g)).toHaveLength(1);
  });
});

describe('when a UI file outside the roots uses a GUI', () => {
  const scene = async () => {
    await write(HUD, component('Hud'));
    await write(PANEL, component('Panel'));
    await spliceInsertComponent(await open(PANEL), 'Hud');
  };

  it('should refuse to delete that GUI, naming the file', async () => {
    await scene();

    expect(await removeRoot(HUD)).toEqual(['client/ui/Panel.tsx']);
    expect(await storage.exists(HUD)).toBe(true);
  });

  it('should follow the GUI to its new name', async () => {
    await scene();

    await renameRoot(HUD, 'Status');
    const source = await read(PANEL);

    expect(source).toContain("import { Status } from '../../ui/Status'");
    expect(source).toContain('<Status />');
    expect(source).not.toContain('Hud');
  });

  it('should not count a file that only has a component of its own by that name', async () => {
    await write(HUD, component('Hud'));
    await write(
      PANEL,
      `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'

const Hud = () => <UiEntity />

export const Panel = () => <UiEntity><Hud /></UiEntity>
`,
    );
    await open(HUD);

    expect(await removeRoot(HUD)).toBeNull();
    expect(await storage.exists(HUD)).toBe(false);
  });
});

describe('when dropping a GUI into a UI file that the GUI itself renders', () => {
  it('should refuse, since the two would render each other without end', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await write(PANEL, component('Panel'));
    await write(
      HUD,
      `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'
import { Panel } from '../client/ui/Panel'

export const Hud = () => <UiEntity><Panel /></UiEntity>
`,
    );
    const before = component('Panel');

    await spliceInsertComponent(await open(PANEL), 'Hud');

    expect(await read(PANEL)).toBe(before);
    expect(warn).toHaveBeenCalledWith(
      '[code-mode] refused to nest',
      'Hud',
      '(would create a cycle)',
    );
    warn.mockRestore();
  });
});

describe('when renaming a GUI to the same name in another case', () => {
  it('keeps the file through a rename that only changes case, on a disk that ignores case', async () => {
    const files = new Map<string, string>();
    const key = (path: string) => path.toLowerCase();
    const storage = createInMemoryStorage();
    const caseless: Storage = {
      ...storage,
      readFile: async path => {
        const text = files.get(key(path));
        if (text === undefined) throw new Error(`ENOENT: ${path}`);
        return new TextEncoder().encode(text) as unknown as Buffer;
      },
      writeFile: async (path, content) => {
        files.set(key(path), new TextDecoder().decode(content as unknown as Uint8Array));
      },
      exists: async path => files.has(key(path)),
      delete: async path => {
        files.delete(key(path));
      },
      list: async dir =>
        dir === 'src/ui'
          ? [...files.keys()]
              .filter(path => path.startsWith('src/ui/'))
              .map(path => ({
                name: path === 'src/ui/hud.tsx' ? 'Hud.tsx' : path.slice(7),
                isDirectory: false,
              }))
          : [],
    };
    files.set(
      'src/ui/hud.tsx',
      `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\n\nexport const Hud = () => <UiEntity />\n`,
    );
    setStorage(caseless);
    await refreshRoots();

    await renameRoot('src/ui/Hud.tsx', 'HUD');

    expect(files.get('src/ui/hud.tsx')).toContain('export const HUD = ');
  });
});
