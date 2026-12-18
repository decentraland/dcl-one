import { parseSync } from 'oxc-parser';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createInMemoryStorage } from '../../../lib/logic/storage/in-memory';
import type { Storage } from '../../../lib/logic/storage/types';
import {
  discoverUiFiles,
  importsReactEcs,
  listTsxFiles,
  REASON_NO_COMPONENT,
  REASON_SYNTAX,
} from './ui-files';

vi.mock('../../../lib/logic/code-parser', () => ({
  getCodeParser: () => ({
    parse: async (filename: string, source: string) => {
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

    expect(await listTsxFiles(storage)).toEqual(['src/client/ui/Hud.tsx', 'src/ui.tsx']);
  });

  it('should list nothing when the scene has no src folder', async () => {
    expect(await listTsxFiles(storage)).toEqual([]);
  });
});

describe('discoverUiFiles', () => {
  it('should keep only the files that import react-ecs, labelled by their path below src', async () => {
    await seed({
      'src/ui.tsx': COMPONENT,
      'src/client/ui/Hud.tsx': COMPONENT,
      'src/plain.tsx': NOT_UI,
    });

    const files = await discoverUiFiles(storage, () => false);

    expect(files).toEqual([
      { filename: 'src/client/ui/Hud.tsx', label: 'client/ui/Hud.tsx', editable: true },
      { filename: 'src/ui.tsx', label: 'ui.tsx', editable: true },
    ]);
  });

  it('should leave out the files the caller skips', async () => {
    await seed({ 'src/ui/MainUI.tsx': COMPONENT, 'src/ui.tsx': COMPONENT });

    const files = await discoverUiFiles(storage, filename => filename === 'src/ui/MainUI.tsx');

    expect(files.map(f => f.filename)).toEqual(['src/ui.tsx']);
  });

  it('should mark a file with no component returning UI as not editable', async () => {
    await seed({ 'src/ui.tsx': RENDERER_ONLY });

    const [file] = await discoverUiFiles(storage, () => false);

    expect(file).toMatchObject({ editable: false, reason: REASON_NO_COMPONENT });
  });

  it('should mark a file with a syntax error as not editable', async () => {
    await seed({ 'src/ui/broken.tsx': BROKEN });

    const [file] = await discoverUiFiles(storage, () => false);

    expect(file).toMatchObject({ editable: false, reason: REASON_SYNTAX });
  });

  it('should judge a file again once its content changes', async () => {
    await seed({ 'src/ui.tsx': RENDERER_ONLY });
    await discoverUiFiles(storage, () => false);
    await seed({ 'src/ui.tsx': COMPONENT });

    const [file] = await discoverUiFiles(storage, () => false);

    expect(file.editable).toBe(true);
  });
});
