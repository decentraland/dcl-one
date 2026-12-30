import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Documents } from '../../lib/sdk/levels';
import type { TestScene } from '../../lib/sdk/levels/library/library.testing';
import { addDoor, DOOR_FILES, openScene } from '../../lib/sdk/levels/library/library.testing';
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
vi.mock('./position', () => ({ getPlacePosition: async () => ({ x: 1, y: 0, z: 1 }) }));
vi.mock('./drawThumbnail', () => ({ drawThumbnail: async () => null }));

const setCard = vi.fn();
const run = async (edit: () => Promise<unknown>) => void (await edit());

/** The hook in a scene, with the levels of the scene as they are at each render. */
async function open(shared: Storage) {
  const scene = await openScene(DOOR_FILES, shared);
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
});
