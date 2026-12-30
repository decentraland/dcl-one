import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Documents } from '../../lib/sdk/levels';
import type { TestScene } from '../../lib/sdk/levels/library/library.testing';
import {
  addDoor,
  addItem,
  DOOR_FILES,
  LAMP,
  LAMP_FILES,
  lock,
  nameFolder,
  openScene,
  writeShared,
} from '../../lib/sdk/levels/library/library.testing';
import type { Storage } from '../../lib/logic/storage';
import { createInMemoryStorage } from '../../lib/logic/storage';
import { refreshUndoRedoState } from '../../redux/data-layer';
import { getMyCard } from './context';
import { useLibrary } from './useLibrary';

const mocks = vi.hoisted(() => ({
  dataLayer: undefined as unknown,
  scene: null as unknown,
  toast: vi.fn(),
  dispatch: vi.fn(),
  getPlacePosition: vi.fn(async () => ({ x: 1, y: 0, z: 1 })),
}));

vi.mock('../../hooks/sdk/useSceneSdk', () => ({ useSceneSdk: () => mocks.scene }));
vi.mock('../../hooks/useSnackbar', () => {
  const snackbar = { pushNotification: mocks.toast };
  return { useSnackbar: () => snackbar };
});
vi.mock('../../redux/hooks', () => ({
  useAppDispatch: () => mocks.dispatch,
  useAppSelector: () => undefined,
}));
vi.mock('../../redux/data-layer', async original => ({
  ...(await original<object>()),
  getDataLayerInterface: () => mocks.dataLayer,
}));
vi.mock('./useSceneName', () => ({ useSceneName: () => 'Harbor' }));
vi.mock('./position', () => ({ getPlacePosition: mocks.getPlacePosition }));
vi.mock('./drawThumbnail', () => ({ drawThumbnail: async () => null }));

const setCard = vi.fn();
const run = async (edit: () => Promise<unknown>) => void (await edit());

/** The hook in a scene, with the levels of the scene as they are at each render. */
async function open(shared: Storage, prepare = (_: TestScene) => {}) {
  const scene = await openScene(DOOR_FILES, shared);
  prepare(scene);
  // The engine of the test is not connected to the host, which would file the edit.
  const getUndoRedoState = async () => ({ canUndo: true, canRedo: false });
  mocks.dataLayer = { ...scene.dataLayer, getUndoRedoState };
  mocks.scene = { engine: scene.engine, events: { on: () => {}, off: () => {} } };
  let active: string | null = null;
  const documents = {
    getState: () => ({ active, tabs: [], pictures: new Map() }),
    isDirty: async () => false,
    replace: scene.session.replace,
    setPicture: async () => {},
    showChanged: vi.fn(),
  } as unknown as Documents;
  const hook = renderHook(() =>
    useLibrary({
      session: scene.session,
      documents,
      state: scene.session.getState(),
      setCard,
      run,
    }),
  );
  await waitFor(() => expect(hook.result.current.panel?.isLoaded).toBe(true));
  const panel = () => hook.result.current.panel!;
  return {
    ...hook,
    scene,
    documents,
    panel,
    openLevel: (id: string) => (active = id),
  };
}

const makeDoor = async (scene: TestScene) => {
  const top = await scene.session.create([addDoor(scene)], 'Door');
  return scene.Link.get(top).level;
};

let shared: Storage;

beforeEach(() => {
  vi.stubGlobal('URL', { ...URL, createObjectURL: () => 'blob:1', revokeObjectURL: () => {} });
  shared = createInMemoryStorage();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('My levels in the panel', () => {
  it('should not be there where the host can’t keep them', async () => {
    const scene = await openScene({}, shared);
    const { move: _, ...fs } = scene.fs;
    mocks.dataLayer = { ...scene.dataLayer, fs };
    const { result } = renderHook(() =>
      useLibrary({
        session: scene.session,
        documents: {} as Documents,
        state: scene.session.getState(),
        setCard,
        run,
      }),
    );
    expect(result.current.panel).toBeNull();
  });

  it('should save a level in one scene and place it in another, telling what happened', async () => {
    const harbor = await open(shared);
    const id = await makeDoor(harbor.scene);
    await act(() => harbor.panel().save(id));
    expect(mocks.toast).toHaveBeenLastCalledWith(
      'success',
      'Door saved to My levels',
      'You can place it in all your scenes',
    );
    expect(setCard).toHaveBeenCalledWith({ fresh: getMyCard(id), isMineFolded: false });
    await act(() => harbor.panel().drop(id));
    expect(mocks.toast).toHaveBeenLastCalledWith('info', 'Door is already in My levels');
    harbor.unmount();

    const other = await open(shared);
    await act(() => other.panel().place(id));
    expect(mocks.toast).toHaveBeenLastCalledWith(
      'success',
      'Door is now in Harbor',
      'Change it here without touching your other scenes',
    );
    expect(other.scene.session.getState().levels.get(id)?.name).toBe('Door');
    await waitFor(() => expect(mocks.dispatch).toHaveBeenCalledWith(refreshUndoRedoState()));
  });

  it('should look for a free place once the one before is placed', async () => {
    const { scene, panel } = await open(shared);
    const id = await makeDoor(scene);
    await act(() => panel().save(id));
    const count = () => [...scene.engine.getEntitiesWith(scene.Link)].length;
    const seen: number[] = [];
    mocks.getPlacePosition.mockImplementation(async () => {
      seen.push(count());
      return { x: 1, y: 0, z: 1 };
    });
    const before = count();
    await act(async () => {
      await Promise.all([panel().place(id), panel().place(id)]);
    });
    expect(seen).toEqual([before, before + 1]);
  });

  it('should place nothing while a level is on screen', async () => {
    const { scene, panel, openLevel } = await open(shared);
    const id = await makeDoor(scene);
    await act(() => panel().save(id));
    const count = [...scene.engine.getEntitiesWith(scene.Link)].length;
    openLevel(id);
    await act(() => panel().place(id));
    expect(mocks.toast).toHaveBeenLastCalledWith('info', 'Go back to Harbor to place it');
    expect([...scene.engine.getEntitiesWith(scene.Link)]).toHaveLength(count);
  });

  it('should delete one only once the user says so', async () => {
    const { scene, panel, result } = await open(shared);
    const id = await makeDoor(scene);
    await act(() => panel().save(id));
    act(() => panel().remove(id));
    expect(panel().levels.has(id)).toBe(true);
    render(<>{result.current.dialog}</>);
    act(() => screen.getByRole('button', { name: 'Delete' }).click());
    await waitFor(() => expect(panel().levels.has(id)).toBe(false));
  });

  it('should try again and delete one that can’t be used, by its card', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { scene, panel, result } = await open(shared);
    const id = await makeDoor(scene);
    await act(() => panel().save(id));
    const path = `~my-levels/${nameFolder('door', id)}/level.json`;
    const content = await shared.readFile(path);
    await writeShared(shared, path, '{');
    act(() => void window.dispatchEvent(new Event('focus')));
    act(() => panel().setIsShown(true));
    await waitFor(() => expect(panel().broken).toHaveLength(1));
    const [{ key }] = panel().broken;

    await act(() => panel().place(key));
    expect(mocks.toast.mock.lastCall?.slice(0, 2)).toEqual(['warning', 'Door can’t be placed']);
    await act(() => panel().retry(key));
    expect(mocks.toast.mock.lastCall?.slice(0, 2)).toEqual(['warning', 'Door still can’t be used']);
    await shared.writeFile(path, content);
    await act(() => panel().retry(key));
    expect(mocks.toast).toHaveBeenLastCalledWith('success', 'Door can be used again');
    expect(panel().levels.has(id)).toBe(true);

    await writeShared(shared, path, '{');
    act(() => void window.dispatchEvent(new Event('focus')));
    await waitFor(() => expect(panel().broken).toHaveLength(1));
    act(() => panel().remove(key));
    render(<>{result.current.dialog}</>);
    act(() => screen.getByRole('button', { name: 'Delete' }).click());
    await waitFor(() => expect(panel().broken).toEqual([]));
    expect(await shared.exists(path)).toBe(false);
  });

  it('should convert the custom items later when their record can’t be read at first', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await addItem(shared, 'lamp', LAMP, { files: LAMP_FILES });
    await writeShared(shared, '~my-levels/converted.json', '{}');
    let unlock = () => {};
    const { panel } = await open(shared, ({ fs }) => {
      unlock = lock(fs, 'readFile', path => path.endsWith('converted.json'));
    });
    await waitFor(() =>
      expect(mocks.toast).toHaveBeenCalledWith(
        'error',
        'My levels could not all be loaded',
        'What became of your custom items can’t be read. Try again',
      ),
    );
    expect(panel().levels.size).toBe(0);
    unlock();
    act(() => panel().setIsShown(true));
    await waitFor(() => expect(panel().levels.has('lamp')).toBe(true));
  });

  it('should warn when what it places came without some of its files', async () => {
    const harbor = await open(shared);
    const id = await makeDoor(harbor.scene);
    await harbor.scene.fs.rm('assets/textures/red wood.png');
    await act(() => harbor.panel().save(id));
    harbor.unmount();
    const { panel } = await open(shared);
    await act(() => panel().place(id));
    expect(mocks.toast).toHaveBeenLastCalledWith(
      'warning',
      'Door came without files that My levels lacks',
      'It may not look right without textures/red wood.png',
    );
  });
});
