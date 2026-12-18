import { afterEach, describe, expect, it } from 'vitest';

import { setStorage } from '../../../lib/data-layer/client/storage';
import { createInMemoryStorage } from '../../../lib/logic/storage/in-memory';
import type { Storage } from '../../../lib/logic/storage/types';
import { generateUiIndex } from './aggregator';
import {
  ensureMainWired,
  LEGACY_UI_FILE,
  refreshRoots,
  refreshUiFiles,
  regenerateAggregator,
  restoreOrphanedUiImport,
  SCENE_ENTRY,
  UI_INDEX,
  UI_INTERACTION,
} from './store-core';

const STOCK_UI = `import ReactEcs, { ReactEcsRenderer, UiEntity } from '@dcl/sdk/react-ecs'

export function setupUi() {
  ReactEcsRenderer.setUiRenderer(uiMenu)
}

export const uiMenu = () => <UiEntity uiTransform={{ width: 300 }} />
`;

const ENTRY_WITH_IMPORT = `import { setupUi } from './ui'

setupUi()
`;

class MemStorage implements Storage {
  files = new Map<string, string>();

  constructor(seed: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(seed)) this.files.set(k, v);
  }

  async readFile(path: string): Promise<Buffer> {
    const v = this.files.get(path);
    if (v === undefined) throw new Error(`ENOENT: ${path}`);
    return new TextEncoder().encode(v) as unknown as Buffer;
  }
  async writeFile(path: string, content: Buffer): Promise<void> {
    this.files.set(path, new TextDecoder().decode(content as unknown as Uint8Array));
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path);
  }
  async delete(path: string): Promise<void> {
    this.files.delete(path);
  }
  async rmdir(): Promise<void> {}
  async list(): Promise<{ name: string; isDirectory: boolean }[]> {
    return [];
  }
  async stat(path: string): Promise<{ size: number }> {
    return { size: this.files.get(path)?.length ?? 0 };
  }
}

describe('code-mode legacy single-file handling', () => {
  afterEach(() => setStorage(undefined as unknown as Storage));

  describe('regenerateAggregator', () => {
    it("keeps a scene's own src/ui.tsx and adds its renderer beside it", async () => {
      const storage = new MemStorage({
        [SCENE_ENTRY]: ENTRY_WITH_IMPORT,
        [LEGACY_UI_FILE]: STOCK_UI,
      });
      setStorage(storage);

      await regenerateAggregator([]);

      expect(storage.files.get(LEGACY_UI_FILE)).toBe(STOCK_UI);
      expect(storage.files.has(`${LEGACY_UI_FILE}.bak`)).toBe(false);
      expect(storage.files.get(UI_INDEX)).toContain('export function setupGuis()');
      expect(storage.files.get(UI_INDEX)).toContain('ReactEcsRenderer.addUiRenderer(');
    });

    it('takes the main renderer when the scene has no src/ui.tsx', async () => {
      const storage = new MemStorage({ [SCENE_ENTRY]: ENTRY_WITH_IMPORT });
      setStorage(storage);

      await regenerateAggregator([]);

      expect(storage.files.get(UI_INDEX)).toContain('export function setupUi()');
      expect(storage.files.get(UI_INDEX)).toContain('ReactEcsRenderer.setUiRenderer(');
    });

    it('removes a blank src/ui.tsx, which would shadow the aggregator as ./ui', async () => {
      const storage = new MemStorage({ [SCENE_ENTRY]: ENTRY_WITH_IMPORT, [LEGACY_UI_FILE]: ' \n' });
      setStorage(storage);

      await regenerateAggregator([]);

      expect(storage.files.has(LEGACY_UI_FILE)).toBe(false);
      expect(storage.files.get(UI_INDEX)).toContain('export function setupUi()');
    });
  });

  describe('ensureMainWired', () => {
    const wired = async (files: Record<string, string>) => {
      const storage = new MemStorage(files);
      setStorage(storage);
      await ensureMainWired();
      return storage.files.get(SCENE_ENTRY);
    };

    it("calls setupGuis after the scene's own setupUi call, leaving that one alone", async () => {
      const entry = `import { setupUi } from './ui'\n\nexport function main() {\n  setupUi()\n}\n`;

      expect(await wired({ [SCENE_ENTRY]: entry, [LEGACY_UI_FILE]: STOCK_UI })).toBe(
        `import { setupGuis } from './ui/index'\nimport { setupUi } from './ui'\n\nexport function main() {\n  setupUi()\n  setupGuis()\n}\n`,
      );
    });

    it('calls setupGuis first thing in main when the scene never calls setupUi, without enabling a commented call', async () => {
      const entry = `export function main() {\n  // setupUi()\n}\n`;

      expect(await wired({ [SCENE_ENTRY]: entry, [LEGACY_UI_FILE]: STOCK_UI })).toBe(
        `import { setupGuis } from './ui/index'\nexport function main() {\n  setupGuis()\n  // setupUi()\n}\n`,
      );
    });

    it('changes nothing once wired', async () => {
      const entry = `import { setupGuis } from './ui/index'\nexport function main() {\n  setupGuis()\n}\n`;

      expect(await wired({ [SCENE_ENTRY]: entry, [LEGACY_UI_FILE]: STOCK_UI })).toBe(entry);
    });

    it('goes back to setupUi once src/ui.tsx is gone', async () => {
      const entry = `import { setupGuis } from './ui/index'\nexport function main() {\n  setupGuis()\n}\n`;

      expect(await wired({ [SCENE_ENTRY]: entry })).toBe(
        `import { setupUi } from './ui'\nexport function main() {\n  setupUi()\n}\n`,
      );
    });

    it('drops the setupGuis call when the scene still calls setupUi after src/ui.tsx is gone', async () => {
      const entry = `import { setupGuis } from './ui/index'\nimport { setupUi } from './ui'\n\nexport function main() {\n  setupUi()\n  setupGuis()\n}\n`;

      expect(await wired({ [SCENE_ENTRY]: entry })).toBe(
        `import { setupUi } from './ui'\n\nexport function main() {\n  setupUi()\n}\n`,
      );
    });
  });

  describe('restoreOrphanedUiImport', () => {
    it('restores the legacy file from its backup when ./ui no longer resolves', async () => {
      const storage = new MemStorage({
        [SCENE_ENTRY]: ENTRY_WITH_IMPORT,
        [`${LEGACY_UI_FILE}.bak`]: STOCK_UI,
      });
      setStorage(storage);

      await restoreOrphanedUiImport();

      expect(storage.files.get(LEGACY_UI_FILE)).toBe(STOCK_UI);
    });

    it('writes an empty aggregator when there is no backup to restore', async () => {
      const storage = new MemStorage({ [SCENE_ENTRY]: ENTRY_WITH_IMPORT });
      setStorage(storage);

      await restoreOrphanedUiImport();

      expect(storage.files.get(UI_INDEX)).toContain('export function setupUi()');
    });

    it('does nothing when ./ui already resolves to the aggregator', async () => {
      const storage = new MemStorage({
        [SCENE_ENTRY]: ENTRY_WITH_IMPORT,
        [UI_INDEX]: 'export function setupUi() {}\n',
        [`${LEGACY_UI_FILE}.bak`]: STOCK_UI,
      });
      setStorage(storage);

      await restoreOrphanedUiImport();

      expect(storage.files.has(LEGACY_UI_FILE)).toBe(false);
    });

    it('does nothing when the scene entry does not import ./ui', async () => {
      const storage = new MemStorage({ [SCENE_ENTRY]: 'export const noUi = true\n' });
      setStorage(storage);

      await restoreOrphanedUiImport();

      expect(storage.files.has(LEGACY_UI_FILE)).toBe(false);
      expect(storage.files.has(UI_INDEX)).toBe(false);
    });
  });
});

describe('code-mode UI file discovery', () => {
  afterEach(() => setStorage(undefined as unknown as Storage));

  const seeded = async (files: Record<string, string>) => {
    const storage = createInMemoryStorage();
    for (const [path, text] of Object.entries(files)) {
      await storage.writeFile(path, new TextEncoder().encode(text) as unknown as Buffer);
    }
    setStorage(storage);
    await refreshRoots();
    return (await refreshUiFiles()).map(f => f.filename);
  };

  it('lists react-ecs files anywhere under src, apart from the roots and what the editor generates', async () => {
    const found = await seeded({
      'src/ui/MainUI.tsx': STOCK_UI,
      [UI_INDEX]: STOCK_UI,
      [UI_INTERACTION]: STOCK_UI,
      'src/ui/widgets/card.tsx': STOCK_UI,
      'src/client/ui/Hud.tsx': STOCK_UI,
      [SCENE_ENTRY]: ENTRY_WITH_IMPORT,
    });

    expect(found).toEqual(['src/client/ui/Hud.tsx', 'src/ui/widgets/card.tsx']);
  });

  it('lists a hand-written src/ui/index.tsx when the editor manages no root', async () => {
    expect(await seeded({ [UI_INDEX]: STOCK_UI, [LEGACY_UI_FILE]: STOCK_UI })).toEqual([
      LEGACY_UI_FILE,
      UI_INDEX,
    ]);
  });

  it('leaves out the empty aggregator it wrote itself', async () => {
    expect(await seeded({ [UI_INDEX]: generateUiIndex([]) })).toEqual([]);
  });
});
