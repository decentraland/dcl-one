import { parseSync } from 'oxc-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { setStorage } from '../../../lib/data-layer/client/storage';
import { createInMemoryStorage } from '../../../lib/logic/storage/in-memory';
import type { Storage } from '../../../lib/logic/storage/types';
import { generateUiIndex } from './aggregator';
import {
  createRootUnlocked,
  ensureMainWired,
  LEGACY_UI_FILE,
  pollDisk,
  refreshRoots,
  refreshUiFiles,
  regenerateAggregator,
  restoreOrphanedUiImport,
  SCENE_ENTRY,
  selectRootFile,
  state,
  UI_FILES_SCAN_EVERY,
  UI_INDEX,
  UI_INDEX_BACKUP,
  UI_INTERACTION,
} from './store-core';

vi.mock('../../../lib/logic/code-parser', () => ({
  getCodeParser: () => ({
    parse: async (filename: string, source: string) => {
      const { program, comments, errors } = parseSync(filename, source);
      return { program, comments, errors };
    },
  }),
}));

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

  describe('ensureMainWired, once src/ui.tsx is gone', () => {
    const wired = async (entry: string) => {
      const storage = new MemStorage({ [SCENE_ENTRY]: entry });
      setStorage(storage);
      await ensureMainWired();
      return storage.files.get(SCENE_ENTRY);
    };

    it('turns the setupGuis call back, not a comment that mentions it', async () => {
      const entry = `import { setupGuis } from './ui/index'\n\nexport function main() {\n  // setupGuis() shows the GUIs\n  setupGuis()\n}\n`;

      expect(await wired(entry)).toBe(
        `import { setupUi } from './ui'\n\nexport function main() {\n  // setupGuis() shows the GUIs\n  setupUi()\n}\n`,
      );
    });

    it('keeps the rest of the line when it drops the setupGuis call', async () => {
      const entry = `import { setupGuis } from './ui/index'\nimport { setupUi } from './ui'\n\nexport function main() {\n  setupUi()\n  setupGuis(); startGame()\n}\n`;

      const next = await wired(entry);

      expect(next).not.toContain('setupGuis');
      expect(next).toContain('startGame()');
    });

    it.each(['// setupUi();', '//setupUi()'])(
      'keeps the enabled call apart from a next line that opens with a parenthesis: %s',
      async comment => {
        const next = await wired(
          `export function main() {\n  ${comment}\n  // then load\n  ;(start)()\n}\n`.replace(
            ';(',
            '(',
          ),
        );

        expect(next).toContain('  setupUi();\n');
      },
    );

    it.each(['\n', ''])(
      'drops a top-level call on the line after its import (ending %j)',
      async end => {
        const entry = `import { setupUi } from './ui'\nexport function main() { setupUi() }\nimport { setupGuis } from './ui/index'\nsetupGuis()${end}`;

        const next = (await wired(entry)) as string;

        expect(next.trimEnd()).toBe(
          `import { setupUi } from './ui'\nexport function main() { setupUi() }`,
        );
      },
    );

    it('keeps the lines around a dropped call apart', async () => {
      const entry = `import { setupGuis } from './ui/index'\nimport { setupUi } from './ui'\n\nexport function main() {\n  setupUi()\n  setupGuis();\n  (start)()\n}\n`;

      const next = (await wired(entry)) as string;
      const main = parseSync('index.ts', next).program.body.at(-1) as any;

      expect(next).not.toContain('setupGuis');
      expect(next.slice(main.declaration.body.body[0].start).startsWith('setupUi()')).toBe(true);
      expect(main.declaration.body.body[0].expression.callee.name).toBe('setupUi');
    });

    it("enables the template's commented call, but not a sentence about it", async () => {
      expect(await wired(`export function main() {\n  //setupUi()\n}\n`)).toBe(
        `import { setupUi } from './ui'\nexport function main() {\n  setupUi()\n}\n`,
      );
      const prose = `export function main() {\n  // setupUi() draws the HUD\n}\n`;
      expect(await wired(prose)).toBe(prose);
    });
  });

  describe('ensureMainWired, when src/ui.tsx appears after the editor wired setupUi', () => {
    const SCENE_UI_NO_SETUP = `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'\n\nexport const Hud = () => <UiEntity />\n`;
    const wired = async (entry: string, sceneUi: string) => {
      const storage = new MemStorage({ [SCENE_ENTRY]: entry, [LEGACY_UI_FILE]: sceneUi });
      setStorage(storage);
      await ensureMainWired();
      return storage.files.get(SCENE_ENTRY);
    };

    it('replaces the setupUi import and call, which src/ui.tsx does not export', async () => {
      const entry = `import { setupUi } from './ui'\n\nexport function main() {\n  setupUi()\n}\n`;

      expect(await wired(entry, SCENE_UI_NO_SETUP)).toBe(
        `import { setupGuis } from './ui/index'\n\nexport function main() {\n  setupGuis()\n}\n`,
      );
    });

    it('keeps the type of a parameter by the name it replaces', async () => {
      const entry = (name: string, from: string) =>
        `import { ${name} } from '${from}'\n\nexport function main() {\n  ${name}()\n}\nexport const run = (${name}: () => void) => ${name}()\n`;

      expect(await wired(entry('setupUi', './ui'), SCENE_UI_NO_SETUP)).toBe(
        entry('setupGuis', './ui/index'),
      );
    });

    it("keeps the other names the entry imports from './ui'", async () => {
      const entry = `import { Hud, setupUi } from './ui'\n\nexport function main() {\n  setupUi()\n}\n`;

      expect(await wired(entry, SCENE_UI_NO_SETUP)).toBe(
        `import { setupGuis } from './ui/index'\nimport { Hud } from './ui'\n\nexport function main() {\n  setupGuis()\n}\n`,
      );
    });

    it('wires a main written as an arrow function', async () => {
      const entry = `export const main = async () => {\n  start()\n}\n`;

      expect(await wired(entry, STOCK_UI)).toBe(
        `import { setupGuis } from './ui/index'\nexport const main = async () => {\n  setupGuis()\n  start()\n}\n`,
      );
    });

    it("leaves the scene's setupUi alone when src/ui.tsx re-exports another module whole", async () => {
      const entry = `import { setupUi } from './ui'\n\nexport function main() {\n  setupUi()\n}\n`;

      expect(await wired(entry, `export * from './client/ui/setup'\n`)).toBe(
        `import { setupGuis } from './ui/index'\nimport { setupUi } from './ui'\n\nexport function main() {\n  setupUi()\n  setupGuis()\n}\n`,
      );
    });

    it('replaces the call, not a comment that mentions it', async () => {
      const entry = `import { setupUi } from './ui'\n\nexport function main() {\n  // setupUi() draws the HUD\n  setupUi()\n}\n`;

      expect(await wired(entry, SCENE_UI_NO_SETUP)).toBe(
        `import { setupGuis } from './ui/index'\n\nexport function main() {\n  // setupUi() draws the HUD\n  setupGuis()\n}\n`,
      );
    });

    it('leaves a commented-out import alone, and the import below it', async () => {
      const entry = `// import { setupUi } from './ui'\nimport { engine } from '@dcl/sdk/ecs'\n\nexport function main() {\n  engine.addSystem(tick)\n}\n`;

      expect(await wired(entry, SCENE_UI_NO_SETUP)).toBe(
        `import { setupGuis } from './ui/index'\n// import { setupUi } from './ui'\nimport { engine } from '@dcl/sdk/ecs'\n\nexport function main() {\n  setupGuis()\n  engine.addSystem(tick)\n}\n`,
      );
    });

    it('retargets every use of setupUi, not only a bare call', async () => {
      const entry = `import { setupUi } from './ui'\n\nexport function main() {\n  onReady(setupUi)\n}\n`;

      expect(await wired(entry, SCENE_UI_NO_SETUP)).toBe(
        `import { setupGuis } from './ui/index'\n\nexport function main() {\n  onReady(setupGuis)\n}\n`,
      );
    });

    it.each([
      ['main closes on the line of the call', `export function main() {\n  setupUi() }\n`],
      [
        'another statement follows on the line',
        `export function main() {\n  setupUi(); start()\n}\n`,
      ],
      [
        'the next line opens with a parenthesis',
        `export function main() {\n  setupUi();\n  (start)()\n}\n`,
      ],
    ])('keeps the call inside main when %s', async (_, body) => {
      const next = (await wired(`import { setupUi } from './ui'\n${body}`, STOCK_UI)) as string;
      const { program, errors } = parseSync('index.ts', next);
      const main = program.body.find(s => s.type === 'ExportNamedDeclaration') as any;
      const calls = main.declaration.body.body.map((s: any) => next.slice(s.start, s.end));

      expect(errors).toEqual([]);
      expect(calls.slice(0, 2).map((c: string) => c.replace(';', ''))).toEqual([
        'setupUi()',
        'setupGuis()',
      ]);
    });

    it('gives the call its own line in a main written on one line', async () => {
      const entry = `import { setupUi } from './ui'\nexport function main() { setupUi() }\n`;

      const next = (await wired(entry, STOCK_UI)) as string;

      expect(next).toBe(
        `import { setupGuis } from './ui/index'\nimport { setupUi } from './ui'\nexport function main() {\n  setupGuis()\n setupUi() }\n`,
      );
      expect(parseSync('index.ts', next).errors).toEqual([]);
    });

    it.each([
      ['export function main(): void {', 'export function main(): void {'],
      [
        'export async function main(): Promise<void> {',
        'export async function main(): Promise<void> {',
      ],
      [
        'export const main = async (): Promise<void> => {',
        'export const main = async (): Promise<void> => {',
      ],
    ])('wires a main with a return type: %s', async open => {
      expect(await wired(`${open}\n  start()\n}\n`, STOCK_UI)).toBe(
        `import { setupGuis } from './ui/index'\n${open}\n  setupGuis()\n  start()\n}\n`,
      );
    });

    it('leaves the entry alone and warns when it finds no main to call setupGuis from', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const entry = `engine.addSystem(update)\n`;

      expect(await wired(entry, STOCK_UI)).toBe(entry);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('setupGuis()'));
      warn.mockRestore();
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

  it('leaves out an aggregator it wrote for roots that are gone since', async () => {
    const index = generateUiIndex([{ component: 'MainUI', from: './MainUI' }]);

    expect(await seeded({ [UI_INDEX]: index })).toEqual([]);
  });
});

describe('a hand-written src/ui/index.tsx', () => {
  afterEach(() => setStorage(undefined as unknown as Storage));

  const scene = async (files: Record<string, string>) => {
    const storage = createInMemoryStorage();
    for (const [path, text] of Object.entries(files)) {
      await storage.writeFile(path, new TextEncoder().encode(text) as unknown as Buffer);
    }
    setStorage(storage);
    await refreshRoots();
    const read = async (path: string) =>
      (await storage.exists(path))
        ? new TextDecoder().decode((await storage.readFile(path)) as unknown as Uint8Array)
        : undefined;
    return { storage, read };
  };

  it('is kept as a backup when a new GUI makes the aggregator take its path', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { read } = await scene({ [UI_INDEX]: STOCK_UI });

    await createRootUnlocked('MainUI');

    expect(await read(UI_INDEX_BACKUP)).toBe(STOCK_UI);
    expect(await read(UI_INDEX)).toBe(generateUiIndex([{ component: 'MainUI', from: './MainUI' }]));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(UI_INDEX_BACKUP));
    warn.mockRestore();
  });

  it('is not backed up when the editor generated it', async () => {
    const { read } = await scene({
      'src/ui/MainUI.tsx': STOCK_UI,
      [UI_INDEX]: generateUiIndex([{ component: 'Old', from: './Old', screenInset: 'none' }]),
    });

    await regenerateAggregator(state.roots);

    expect(await read(UI_INDEX_BACKUP)).toBeUndefined();
  });
});

describe('backing up a hand-written src/ui/index.tsx', () => {
  afterEach(() => {
    setStorage(undefined as unknown as Storage);
    vi.restoreAllMocks();
  });

  const ROOTS = [{ name: 'MainUI', filename: 'src/ui/MainUI.tsx', topLevel: true }] as Parameters<
    typeof regenerateAggregator
  >[0];

  it('never replaces an earlier backup', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const storage = new MemStorage({ [UI_INDEX]: STOCK_UI, [UI_INDEX_BACKUP]: 'the first one' });
    setStorage(storage);

    await regenerateAggregator(ROOTS);

    expect(storage.files.get(UI_INDEX_BACKUP)).toBe('the first one');
    expect(storage.files.get(`${UI_INDEX_BACKUP}2`)).toBe(STOCK_UI);
    expect(storage.files.get(UI_INDEX)).toContain('<MainUI />');
  });

  it('leaves the file alone when the backup cannot be written', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    class NoBackups extends MemStorage {
      async writeFile(path: string, content: Buffer): Promise<void> {
        if (path.startsWith(UI_INDEX_BACKUP)) throw new Error('ENOSPC');
        return super.writeFile(path, content);
      }
    }
    const storage = new NoBackups({ [UI_INDEX]: STOCK_UI });
    setStorage(storage);

    await regenerateAggregator(ROOTS);

    expect(storage.files.get(UI_INDEX)).toBe(STOCK_UI);
  });
});

describe('when the entry cannot be wired the first time', () => {
  afterEach(() => {
    setStorage(undefined as unknown as Storage);
    vi.restoreAllMocks();
  });

  it('wires it on a later scan, once its syntax error is fixed', async () => {
    const storage = createInMemoryStorage();
    const put = (path: string, text: string) =>
      storage.writeFile(path, new TextEncoder().encode(text) as unknown as Buffer);
    setStorage(storage);
    await put(SCENE_ENTRY, `export function main( {\n  //setupUi()\n}\n`);
    await createRootUnlocked('MainUI');

    await put(SCENE_ENTRY, `export function main() {\n  //setupUi()\n}\n`);
    for (let i = 0; i < UI_FILES_SCAN_EVERY; i++) await pollDisk();

    expect(new TextDecoder().decode((await storage.readFile(SCENE_ENTRY)) as any)).toBe(
      `import { setupUi } from './ui'\nexport function main() {\n  setupUi()\n}\n`,
    );
  });
});

describe('when src/ui.tsx appears and one of the two files cannot be written', () => {
  afterEach(() => {
    setStorage(undefined as unknown as Storage);
    vi.restoreAllMocks();
  });

  it.each([UI_INDEX, SCENE_ENTRY])('tries again until %s is written', async failing => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let fails = false;
    class Flaky extends MemStorage {
      async writeFile(path: string, content: Buffer): Promise<void> {
        if (fails && path === failing) throw new Error('EBUSY');
        return super.writeFile(path, content);
      }
    }
    const storage = new Flaky({ [SCENE_ENTRY]: ENTRY_WITH_IMPORT });
    setStorage(storage);
    await regenerateAggregator([]);
    storage.files.set(LEGACY_UI_FILE, `export const Hud = 1\n`);

    fails = true;
    await regenerateAggregator([]);
    expect(storage.files.get(SCENE_ENTRY)).toBe(ENTRY_WITH_IMPORT);

    fails = false;
    await regenerateAggregator([]);
    expect(storage.files.get(UI_INDEX)).toContain('export function setupGuis()');
    expect(storage.files.get(SCENE_ENTRY)).toContain('setupGuis()');
    expect(storage.files.get(SCENE_ENTRY)).not.toContain('setupUi');
  });
});

describe('opening a file the canvas cannot show', () => {
  afterEach(() => setStorage(undefined as unknown as Storage));

  const GOOD = 'src/client/Good.tsx';
  const BROKEN = 'src/client/Broken.tsx';

  it('keeps nothing of the previous file when the new one has a syntax error', async () => {
    setStorage(new MemStorage({ [GOOD]: STOCK_UI, [BROKEN]: 'export const x = <' }));
    await selectRootFile(GOOD);

    await selectRootFile(BROKEN);

    expect(state).toMatchObject({ filename: BROKEN, source: 'export const x = <', parsed: null });
    expect(state.program).toBeUndefined();
    expect(state.error).toMatch(/syntax error/i);
  });

  it('drops the canvas nodes once the open file has no component returning JSX', async () => {
    const storage = new MemStorage({ [GOOD]: STOCK_UI });
    setStorage(storage);
    await selectRootFile(GOOD);
    expect(state.parsed).not.toBeNull();

    storage.files.set(
      GOOD,
      `// moved\n${STOCK_UI.replace('=> <UiEntity uiTransform={{ width: 300 }} />', '=> {\n  const x = <UiEntity />\n  return x\n}')}`,
    );
    await pollDisk();

    expect(state.source).toContain('// moved');
    expect(state.parsed).toBeNull();
  });
});

describe('a file that exists and cannot be read', () => {
  afterEach(() => setStorage(undefined as unknown as Storage));

  class Unreadable extends MemStorage {
    constructor(
      seed: Record<string, string>,
      private locked: string,
    ) {
      super(seed);
    }
    async readFile(path: string): Promise<Buffer> {
      if (path === this.locked) throw new Error(`EACCES: ${path}`);
      return super.readFile(path);
    }
  }

  const ROOTS = [{ name: 'MainUI', filename: 'src/ui/MainUI.tsx', topLevel: true }] as Parameters<
    typeof regenerateAggregator
  >[0];

  it('is not deleted as a blank src/ui.tsx', async () => {
    const storage = new Unreadable({ [LEGACY_UI_FILE]: STOCK_UI }, LEGACY_UI_FILE);
    setStorage(storage);

    await regenerateAggregator(ROOTS);

    expect(storage.files.get(LEGACY_UI_FILE)).toBe(STOCK_UI);
  });

  it('is not overwritten as a generated src/ui/index.tsx', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const storage = new Unreadable({ [UI_INDEX]: STOCK_UI }, UI_INDEX);
    setStorage(storage);

    await regenerateAggregator(ROOTS);

    expect(storage.files.get(UI_INDEX)).toBe(STOCK_UI);
    warn.mockRestore();
  });

  it('keeps the aggregator due for its other form until src/ui/index.tsx can be read again', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const files = {
      [SCENE_ENTRY]: `export function main() {\n}\n`,
      'src/ui/MainUI.tsx': STOCK_UI,
    };
    const readable = new MemStorage(files);
    setStorage(readable);
    await regenerateAggregator(ROOTS);

    readable.files.set(LEGACY_UI_FILE, STOCK_UI);
    setStorage(new Unreadable(Object.fromEntries(readable.files), UI_INDEX));
    await regenerateAggregator(ROOTS);
    setStorage(readable);
    await regenerateAggregator(ROOTS);

    expect(readable.files.get(UI_INDEX)).toContain('export function setupGuis()');
    expect(readable.files.get(SCENE_ENTRY)).toContain('setupGuis()');
    warn.mockRestore();
  });
});

describe('naming a root', () => {
  afterEach(() => setStorage(undefined as unknown as Storage));

  it('avoids a file in src/ui whose name differs only by case', async () => {
    const storage = createInMemoryStorage();
    await storage.writeFile(
      'src/ui/hud.tsx',
      new TextEncoder().encode(STOCK_UI) as unknown as Buffer,
    );
    setStorage(storage);
    await refreshRoots();

    expect(await createRootUnlocked('Hud')).toBe('Hud1');
    expect(await storage.exists('src/ui/Hud1.tsx')).toBe(true);
  });
});

describe('polling the disk', () => {
  afterEach(() => setStorage(undefined as unknown as Storage));

  const scan = async () => {
    for (let i = 0; i < UI_FILES_SCAN_EVERY; i++) await pollDisk();
  };

  it('switches the aggregator and its wiring when src/ui.tsx appears, and back when it goes', async () => {
    const storage = createInMemoryStorage();
    const write = (path: string, text: string) =>
      storage.writeFile(path, new TextEncoder().encode(text) as unknown as Buffer);
    const read = async (path: string) =>
      new TextDecoder().decode((await storage.readFile(path)) as unknown as Uint8Array);
    await write(SCENE_ENTRY, `export function main() {\n}\n`);
    setStorage(storage);
    await createRootUnlocked('MainUI');
    expect(await read(UI_INDEX)).toContain('export function setupUi()');

    await write(LEGACY_UI_FILE, STOCK_UI);
    await scan();

    expect(await read(UI_INDEX)).toContain('export function setupGuis()');
    expect(await read(SCENE_ENTRY)).toContain('setupGuis()');

    await storage.delete(LEGACY_UI_FILE);
    await scan();

    expect(await read(UI_INDEX)).toContain('export function setupUi()');
    expect(await read(SCENE_ENTRY)).not.toContain('setupGuis');
  });

  it('rewires the entry when a root and src/ui.tsx arrive together, between two scans', async () => {
    const storage = createInMemoryStorage();
    const write = (path: string, text: string) =>
      storage.writeFile(path, new TextEncoder().encode(text) as unknown as Buffer);
    const read = async (path: string) =>
      new TextDecoder().decode((await storage.readFile(path)) as unknown as Uint8Array);
    await write(SCENE_ENTRY, `export function main() {\n}\n`);
    setStorage(storage);
    await createRootUnlocked('MainUI');

    await write(LEGACY_UI_FILE, STOCK_UI);
    await write('src/ui/Shop.tsx', STOCK_UI);
    await pollDisk();

    expect(await read(UI_INDEX)).toContain('export function setupGuis()');
    expect(await read(SCENE_ENTRY)).toContain('setupGuis()');
  });
});
