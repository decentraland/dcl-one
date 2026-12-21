import { parseSync } from 'oxc-parser';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryStorage } from '../../../lib/logic/storage/in-memory';
import type { Storage } from '../../../lib/logic/storage/types';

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

const HUD = 'src/client/ui/Hud.tsx';

/** `bootstrapCodeMode` runs once per module instance, so each test loads its own. */
async function freshStore(files: Record<string, string>) {
  vi.resetModules();
  const storage = createInMemoryStorage();
  for (const [path, text] of Object.entries(files)) {
    await storage.writeFile(path, new TextEncoder().encode(text) as unknown as Buffer);
  }
  const { setStorage } = await import('../../../lib/data-layer/client/storage');
  setStorage(storage);
  return { storage, core: await import('./store-core') };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('when the editor starts on a scene with no root', () => {
  it('should open the first UI file it can edit', async () => {
    const { core } = await freshStore({ [HUD]: component('Hud'), 'src/ui.tsx': '<<<' });

    core.bootstrapCodeMode();
    await vi.waitFor(() => expect(core.state.filename).toBe(HUD));
  });

  it('should leave the canvas on a GUI made while the scan was running', async () => {
    const { storage, core } = await freshStore({ [HUD]: component('Hud') });
    let release = () => {};
    const scanning = new Promise<void>(resolve => (release = resolve));
    let reached = () => {};
    const scanStarted = new Promise<void>(resolve => (reached = resolve));
    const list = storage.list.bind(storage);
    (storage as Storage).list = async path => {
      if (path === 'src') {
        reached();
        await scanning;
      }
      return list(path);
    };

    core.bootstrapCodeMode();
    await scanStarted;
    await core.createRootUnlocked('MainUI');
    release();
    await vi.waitFor(() => expect(core.state.uiFiles.map(f => f.filename)).toEqual([HUD]));
    await vi.advanceTimersByTimeAsync(0);

    expect(core.state.filename).toBe('src/ui/MainUI.tsx');
  });
});
