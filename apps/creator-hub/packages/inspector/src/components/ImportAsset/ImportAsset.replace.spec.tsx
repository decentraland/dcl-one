import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useEffect } from 'react';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { importAsset } from '../../redux/data-layer';
import type { ModelAsset } from './types';
import type * as Utils from './utils';
import { ImportAsset } from './index';

type PreviewProps = { value: File; onScreenshot: (thumbnail?: string) => void };

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  catalog: { basePath: 'assets', assets: [] as { path: string }[] },
}));

vi.mock('../../redux/hooks', () => ({
  useAppDispatch: () => mocks.dispatch,
  useAppSelector: () => mocks.catalog,
}));
// As the real one, it reports back for models and images alone.
vi.mock('../AssetPreview', () => ({
  AssetPreview: ({ value, onScreenshot }: PreviewProps) => {
    useEffect(() => {
      if (/\.(glb|png|jpg)$/.test(value.name)) onScreenshot(undefined);
    }, []);
    return null;
  },
}));
vi.mock('../AssetPreview/utils', () => ({ isEmote: vi.fn().mockResolvedValue(false) }));
// The fixtures have no glTF to validate: a .glb is a model with nothing beside it.
vi.mock('./utils', async importOriginal => {
  const actual = await importOriginal<typeof Utils>();
  return {
    ...actual,
    processAssets: async (files: File[]) =>
      (await actual.processAssets(files)).map(asset =>
        asset.extension === 'glb'
          ? ({ ...asset, error: undefined, buffers: [], images: [] } as unknown as ModelAsset)
          : asset,
      ),
  };
});

const NAME_ERROR = /already exists/i;

describe('ImportAsset over the files of the scene', () => {
  /** Drops a file on a field that takes any, and waits for the dialog to be ready to import. */
  const drop = async (fileName: string) => {
    const { container } = render(
      <DndProvider backend={HTML5Backend}>
        <ImportAsset
          mode="field"
          showFileExplorer
        />
      </DndProvider>,
    );
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File([new Uint8Array([1])], fileName);
    await act(async () => {
      fireEvent.change(input, { target: { files: [file] } });
    });
    await waitFor(() => expect(importButton()).toHaveProperty('disabled', false));
  };

  const importButton = () => screen.getByRole('button', { name: /^import$/i });
  const replaceButton = () => screen.queryByRole('button', { name: /^replace$/i });
  const click = (button: HTMLElement) =>
    act(async () => {
      fireEvent.click(button);
    });

  /** The scene paths the dialog asked the data layer to write. */
  const writtenPaths = () =>
    mocks.dispatch.mock.calls
      .map(([action]) => action)
      .filter(importAsset.match)
      .flatMap(({ payload }) =>
        [...payload.content.keys()].map(
          file => `${payload.basePath}/${payload.assetPackageName}/${file}`,
        ),
      );

  beforeEach(() => {
    mocks.dispatch.mockReset();
    mocks.catalog = { basePath: 'assets', assets: [] };
  });

  afterEach(() => {
    cleanup();
  });

  describe.each([
    ['thing.glb', 'assets/Models/thing/thing.glb'],
    ['sky.png', 'assets/Images/sky.png'],
    ['photo.jpg', 'assets/Images/photo.jpg'],
    ['laser.mp3', 'assets/Audio/laser.mp3'],
    ['intro.mp4', 'assets/Video/intro.mp4'],
    ['door.ts', 'assets/Scripts/door.ts'],
    ['panel.tsx', 'assets/Other/panel.tsx'],
  ])('when %s is imported', (fileName, path) => {
    it('should import it at once while the scene has no such file', async () => {
      mocks.catalog.assets = [{ path: 'assets/scene/main.composite' }];
      await drop(fileName);
      expect(screen.queryByText(NAME_ERROR)).toBeNull();

      await click(importButton());

      expect(replaceButton()).toBeNull();
      expect(writtenPaths()).toEqual([path]);
    });

    it('should ask before it replaces the one the scene has', async () => {
      mocks.catalog.assets = [{ path }];
      await drop(fileName);
      expect(screen.queryByText(NAME_ERROR)).not.toBeNull();

      await click(importButton());
      expect(writtenPaths()).toEqual([]);

      await click(replaceButton()!);
      expect(writtenPaths()).toEqual([path]);
    });
  });

  it('should ask when the names differ only in case, which are one file on macOS and Windows', async () => {
    mocks.catalog.assets = [{ path: 'assets/Models/Thing/Thing.glb' }];
    await drop('thing.glb');
    expect(screen.queryByText(NAME_ERROR)).not.toBeNull();
  });

  it.each([
    'assets/scene/Models/thing/thing.glb',
    'assets/asset-packs/Models/thing/thing.glb',
    'assets/builder/Models/thing/thing.glb',
    'assets/thing/thing.glb',
  ])('should not ask for %s, which the import leaves as it is', async path => {
    mocks.catalog.assets = [{ path }];
    await drop('thing.glb');
    expect(screen.queryByText(NAME_ERROR)).toBeNull();
  });
});
