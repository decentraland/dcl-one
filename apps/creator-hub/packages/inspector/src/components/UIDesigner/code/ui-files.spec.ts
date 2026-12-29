import { parseSync } from 'oxc-parser';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryStorage } from '../../../lib/logic/storage/in-memory';
import type { Storage } from '../../../lib/logic/storage/types';
import {
  discoverUiFiles,
  importsReactEcs,
  listTsxFiles,
  MAX_DEPTH,
  MAX_FILES,
  REASON_NO_COMPONENT,
  REASON_SYNTAX,
} from './ui-files';

const parser = vi.hoisted(() => ({ down: false }));

vi.mock('../../../lib/logic/code-parser', () => ({
  getCodeParser: () => ({
    parse: async (filename: string, source: string) => {
      if (parser.down) throw new Error('parser unreachable');
      const { program, comments, errors } = parseSync(filename, source);
      return { program, comments, errors };
    },
  }),
}));

const COMPONENT = `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'

export const Hud = () => <UiEntity uiTransform={{ width: 300 }} />
`;

const RENDERER_ONLY = `import ReactEcs, { ReactEcsRenderer } from '@dcl/sdk/react-ecs'
import { Hud } from './client/ui/Hud'

export function setupUi() {
  ReactEcsRenderer.setUiRenderer(Hud)
}
`;

const BROKEN = `import ReactEcs, { UiEntity } from '@dcl/sdk/react-ecs'

export const Broken = () => <UiEntity uiTransform={{ width: }} />
`;

const NOT_UI = `export const Plain = () => <div />
`;

const encode = (text: string) => new TextEncoder().encode(text) as unknown as Buffer;

let storage: Storage;

const seed = async (files: Record<string, string>) => {
  for (const [path, text] of Object.entries(files)) await storage.writeFile(path, encode(text));
};

beforeEach(() => {
  storage = createInMemoryStorage();
  parser.down = false;
});

describe('importsReactEcs', () => {
  it('should accept the SDK entry and the package itself', () => {
    expect(importsReactEcs(`import ReactEcs from '@dcl/sdk/react-ecs'`)).toBe(true);
    expect(importsReactEcs(`import ReactEcs from "@dcl/react-ecs"`)).toBe(true);
  });

  it('should reject a file that imports neither', () => {
    expect(importsReactEcs(`import { engine } from '@dcl/sdk/ecs'`)).toBe(false);
  });
});

describe('listTsxFiles', () => {
  it('should list .tsx files at any depth under src, and nothing else', async () => {
    await seed({
      'src/ui.tsx': COMPONENT,
      'src/index.ts': '',
      'src/client/ui/Hud.tsx': COMPONENT,
      'assets/Scripts/Panel.tsx': COMPONENT,
    });

    expect(await listTsxFiles(storage)).toEqual({
      paths: ['src/client/ui/Hud.tsx', 'src/ui.tsx'],
      truncated: false,
    });
  });

  it('should list nothing when the scene has no src folder', async () => {
    expect(await listTsxFiles(storage)).toEqual({ paths: [], truncated: false });
  });

  it('should skip dot folders and node_modules', async () => {
    await seed({
      'src/.cache/Hud.tsx': COMPONENT,
      'src/node_modules/pkg/Hud.tsx': COMPONENT,
      'src/Hud.tsx': COMPONENT,
    });

    expect((await listTsxFiles(storage)).paths).toEqual(['src/Hud.tsx']);
  });

  it('should not go deeper than the depth limit', async () => {
    const folders = (count: number) => Array.from({ length: count }, (_, i) => `d${i}`).join('/');
    await seed({
      [`src/${folders(MAX_DEPTH)}/In.tsx`]: COMPONENT,
      [`src/${folders(MAX_DEPTH + 1)}/Out.tsx`]: COMPONENT,
    });

    expect((await listTsxFiles(storage)).paths).toEqual([`src/${folders(MAX_DEPTH)}/In.tsx`]);
  });

  it('should keep the first files by path and say so when the scene has more than a scan reads', async () => {
    const name = (i: number) => `src/many/F${String(i).padStart(4, '0')}.tsx`;
    const files: Record<string, string> = {};
    for (let i = MAX_FILES + 4; i >= 0; i--) files[name(i)] = '';
    await seed(files);

    const { paths, truncated } = await listTsxFiles(storage);

    expect(truncated).toBe(true);
    expect(paths).toHaveLength(MAX_FILES);
    expect(paths[0]).toBe(name(0));
    expect(paths[MAX_FILES - 1]).toBe(name(MAX_FILES - 1));
  });
});

describe('discoverUiFiles', () => {
  it('should keep only the files that import react-ecs, labelled by their path below src', async () => {
    await seed({
      'src/ui.tsx': COMPONENT,
      'src/client/ui/Hud.tsx': COMPONENT,
      'src/plain.tsx': NOT_UI,
    });

    const { files, truncated } = await discoverUiFiles(storage, () => false);

    expect(truncated).toBe(false);
    expect(files).toEqual([
      { filename: 'src/client/ui/Hud.tsx', label: 'client/ui/Hud.tsx', editable: true },
      { filename: 'src/ui.tsx', label: 'ui.tsx', editable: true },
    ]);
  });

  it('should leave out the files the caller skips', async () => {
    await seed({ 'src/ui/MainUI.tsx': COMPONENT, 'src/ui.tsx': COMPONENT });

    const { files } = await discoverUiFiles(storage, filename => filename === 'src/ui/MainUI.tsx');

    expect(files.map(f => f.filename)).toEqual(['src/ui.tsx']);
  });

  it('should mark a file with no component returning UI as not editable', async () => {
    await seed({ 'src/ui.tsx': RENDERER_ONLY });

    const [file] = (await discoverUiFiles(storage, () => false)).files;

    expect(file).toMatchObject({ editable: false, reason: REASON_NO_COMPONENT });
  });

  it('should mark a file with a syntax error as not editable', async () => {
    await seed({ 'src/ui/broken.tsx': BROKEN });

    const [file] = (await discoverUiFiles(storage, () => false)).files;

    expect(file).toMatchObject({ editable: false, reason: REASON_SYNTAX });
  });

  it('should judge a file again once its content changes', async () => {
    await seed({ 'src/ui.tsx': RENDERER_ONLY });
    await discoverUiFiles(storage, () => false);
    await seed({ 'src/ui.tsx': COMPONENT });

    const [file] = (await discoverUiFiles(storage, () => false)).files;

    expect(file.editable).toBe(true);
  });

  it('should not hold a parser failure against the file once the parser answers again', async () => {
    await seed({ 'src/ui.tsx': COMPONENT });
    parser.down = true;
    const [during] = (await discoverUiFiles(storage, () => false)).files;
    parser.down = false;

    const [after] = (await discoverUiFiles(storage, () => false)).files;

    expect(during).toMatchObject({ editable: true });
    expect(after).toEqual({ filename: 'src/ui.tsx', label: 'ui.tsx', editable: true });
  });

  it('should keep the last answer for a file while the parser fails', async () => {
    await seed({ 'src/ui.tsx': RENDERER_ONLY });
    await discoverUiFiles(storage, () => false);
    parser.down = true;

    const [file] = (await discoverUiFiles(storage, () => false)).files;

    expect(file).toMatchObject({ editable: false, reason: REASON_NO_COMPONENT });
  });
});
