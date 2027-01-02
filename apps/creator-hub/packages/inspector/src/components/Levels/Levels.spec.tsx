import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Entity } from '@dcl/ecs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEngineContext } from '../../lib/data-layer/host/utils/engine';
import type { LevelInstanceComponent } from '../../lib/sdk/components';
import type { CopyStatus, Level, LevelSession } from '../../lib/sdk/levels';
import { EMPTY_STATE } from '../../lib/sdk/levels';
import type { SdkContextValue } from '../../lib/sdk/context';
import { createOperations } from '../../lib/sdk/operations';
import { ROOT } from '../../lib/sdk/tree';
import { CopyDetails, LevelsTab } from '.';
import type { LevelsContextValue, LevelTabs, MyLevelsPanel } from './context';
import { LevelsContext, MyLevelsContext } from './context';
import { CreateLevelModal } from './CreateLevelModal';
import { createContextValue } from './Levels.testing';

const mocks = vi.hoisted(() => ({
  sdk: null as unknown,
  dropped: null as null | {
    canDrop: (item: { items: number[] }) => boolean;
    drop: (item: { items: number[] }) => void;
  },
}));

vi.mock('../../hooks/sdk/useSdk', () => ({ useSdk: () => mocks.sdk }));
vi.mock('../../hooks/sdk/useSceneSdk', () => ({ useSceneSdk: () => mocks.sdk }));
vi.mock('../../lib/sdk/levels/switch', async importOriginal => ({
  ...(await importOriginal<object>()),
  areLevelsEnabled: () => true,
}));
vi.mock('react-dnd', () => ({
  useDrag: () => [{ isDragging: false }, () => {}],
  useDrop: (getSpec: () => typeof mocks.dropped) => {
    mocks.dropped = getSpec();
    return [{ isOver: false }, () => {}];
  },
}));

function setUp(link: Partial<LevelInstanceComponent> = {}) {
  const { engine, components } = createEngineContext();
  const operations = createOperations(engine);
  const top = operations.addChild(ROOT, 'Door');
  const part = operations.addChild(top, 'Handle');
  const Link = engine.getComponent('inspector::LevelInstance') as typeof components.LevelInstance;
  Link.create(top, {
    level: 'door',
    revision: '1',
    parts: [
      { part: 512, entity: top },
      { part: 513, entity: part },
    ],
    overrides: [],
    ...link,
  });
  mocks.sdk = {
    engine,
    operations,
    components,
    events: { on: vi.fn(), off: vi.fn() },
  };
  return { top, part };
}

const makeSession = (status: CopyStatus = 'ok') => ({
  getStatus: () => status,
  getState: () => EMPTY_STATE,
  create: vi.fn(async ([entity]: readonly Entity[]) => entity),
  draft: vi.fn(() => level('new', 'New')[1]),
  canPlace: () => true,
  update: vi.fn(async () => {}),
  reset: vi.fn(async () => {}),
  applyToLevel: vi.fn(async () => {}),
  unlink: vi.fn(async () => {}),
});

const level = (id: string, name: string): [string, Level] => [
  id,
  {
    id,
    name,
    engine: createEngineContext().engine,
    parts: new Map([[512, { name }]]),
  } as unknown as Level,
];

function show(ui: React.ReactNode, value: Partial<LevelsContextValue> & { status?: CopyStatus }) {
  const session = makeSession(value.status);
  render(
    <LevelsContext.Provider
      value={{
        ...createContextValue(),
        session: session as unknown as LevelSession,
        state: { ...EMPTY_STATE, isLoaded: true, levels: new Map([level('door', 'Door')]) },
        ...value,
      }}
    >
      {ui}
    </LevelsContext.Provider>,
  );
  return session;
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the details of a copy', () => {
  const overrides = [
    { part: 512, component: 'core::Transform', path: ['scale'] },
    { part: 513, component: 'core-schema::Name', path: [] },
  ];

  it('should list the changes of all its parts on the copy itself', () => {
    const { top } = setUp({ overrides });
    show(<CopyDetails entity={top} />, {});

    expect(screen.getByText('Copy · 1 in this scene')).toBeTruthy();
    expect(screen.getByRole('heading').textContent).toBe('2 changes on this copy only');
    expect(screen.getAllByRole('listitem').map(item => item.firstChild?.textContent)).toEqual([
      'Scale',
      'Handle › Name',
    ]);
  });

  it('should list only its own changes on a part', () => {
    const { part } = setUp({ overrides });
    show(<CopyDetails entity={part} />, {});

    expect(screen.getByText('Part of Door')).toBeTruthy();
    expect(screen.getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    expect(screen.queryByText('Unlink from level')).toBeNull();
  });

  it('should reset and apply one change', () => {
    const { top } = setUp({ overrides });
    const session = show(<CopyDetails entity={top} />, {});

    fireEvent.click(screen.getByRole('button', { name: 'Reset Scale' }));
    fireEvent.click(screen.getByRole('button', { name: 'Apply Handle › Name to all copies' }));

    expect(session.reset).toHaveBeenCalledWith(top, [expect.objectContaining(overrides[0])]);
    expect(session.applyToLevel).toHaveBeenCalledWith(top, expect.objectContaining(overrides[1]));
  });

  it('should let the open tabs know of what it applies', () => {
    const { top } = setUp({ overrides });
    const applyToLevel = vi.fn(async () => {});
    const tabs = {
      active: null,
      applyToLevel,
      takePicture: vi.fn(async () => null),
      showChanged: vi.fn(),
      pictures: new Map(),
    } as unknown as LevelTabs;
    const session = show(<CopyDetails entity={top} />, { tabs });

    fireEvent.click(screen.getByRole('button', { name: 'Apply Handle › Name to all copies' }));

    expect(applyToLevel).toHaveBeenCalledWith(top, expect.objectContaining(overrides[1]));
    expect(session.applyToLevel).not.toHaveBeenCalled();
  });

  it('should only offer to repair a copy that lost or gained parts', () => {
    const { top } = setUp({ overrides });
    const session = show(<CopyDetails entity={top} />, { status: 'changed' });

    expect(screen.queryByRole('listitem')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Repair' }));

    expect(session.update).toHaveBeenCalledWith(top);
  });

  it('should still let go of a level that is gone', () => {
    const { top } = setUp({ level: 'other' });
    const { actions } = createContextValue();
    show(<CopyDetails entity={top} />, { status: 'missing', actions });

    expect(screen.getByRole('alert').textContent).toContain('is not in the scene');
    fireEvent.click(screen.getByRole('button', { name: 'More options' }));
    fireEvent.click(screen.getByText('Unlink from level'));
    expect(actions.unlink).toHaveBeenCalledWith(expect.objectContaining({ top }));
  });

  it('should go to the part of a change', () => {
    const { top, part } = setUp({ overrides });
    show(<CopyDetails entity={top} />, {});

    fireEvent.click(screen.getByRole('button', { name: 'Handle › Name' }));

    expect((mocks.sdk as SdkContextValue).operations.getSelectedEntities()).toEqual([part]);
  });
});

describe('the levels tab', () => {
  beforeEach(() => void setUp());
  const getCards = () => screen.queryAllByTitle(/^Drag/);

  it('should select a card with a click and open it with a double click or Enter', () => {
    const setCard = vi.fn();
    const open = vi.fn();
    const tabs = { open, pictures: new Map(), tabs: [], active: null } as unknown as LevelTabs;
    show(<LevelsTab />, { setCard, tabs });
    const [card] = getCards();

    fireEvent.click(card);
    expect(setCard).toHaveBeenCalledWith({ selected: 'door' });
    expect(open).not.toHaveBeenCalled();

    fireEvent.doubleClick(card);
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(open.mock.calls).toEqual([['door'], ['door']]);
  });

  it.each([
    ['Enter', 'Portal'],
    ['Escape', null],
  ])('should rename a card in place: %s', (key, expected) => {
    const { actions } = createContextValue();
    const setCard = vi.fn();
    show(<LevelsTab />, {
      actions,
      setCard,
      card: { ...createContextValue().card, selected: 'door', renaming: 'door' },
    });
    const field = screen.getByLabelText('Level name');
    fireEvent.change(field, { target: { value: 'Portal' } });
    fireEvent.keyDown(field, { key });

    expect(setCard).toHaveBeenCalledWith({ renaming: null });
    if (expected) expect(actions.rename).toHaveBeenCalledWith('door', expected);
    else expect(actions.rename).not.toHaveBeenCalled();
  });

  it('should make a level of what is dropped from the tree, but not of the part of a copy', () => {
    const { top, part } = setUp();
    const startCreating = vi.fn();
    show(<LevelsTab />, { startCreating });

    expect(mocks.dropped?.canDrop({ items: [part] })).toBe(false);
    expect(mocks.dropped?.canDrop({ items: [top] })).toBe(true);
    mocks.dropped?.drop({ items: [top] });

    expect(startCreating).toHaveBeenCalledWith([top]);
  });

  it('should list the levels that match the search by name', () => {
    const levels = new Map([level('b', 'Tree'), level('a', 'Door')]);
    show(<LevelsTab />, { state: { ...EMPTY_STATE, isLoaded: true, levels } });
    const names = () => getCards().map(card => card.textContent);
    expect(names()).toEqual(['DoorNot placed yet', 'TreeNot placed yet']);

    fireEvent.change(screen.getByRole('textbox', { name: 'Search levels' }), {
      target: { value: 'tr' },
    });

    expect(names()).toEqual(['TreeNot placed yet']);
  });

  it('should name the files it can’t use and the levels that contain themselves', () => {
    const problems = [{ path: 'assets/levels/x/level.json', message: 'Not valid JSON' }];
    const levels = new Map([level('a', 'Door')]);
    const loops = new Set(['a']);
    const skipped = new Set(['a']);
    show(<LevelsTab />, { state: { isLoaded: true, levels, problems, loops, skipped } });

    expect(screen.getAllByRole('alert').map(alert => alert.textContent)).toEqual([
      'assets/levels/x/level.json can’t be used: Not valid JSON.',
      '“Door” contains itself, so its copies don’t follow it.',
      '“Door” has copies that would get too many parts at once. Update them one by one.',
    ]);
  });
});

describe('the dialog that names a level', () => {
  it('should start from the name of the entity and create it', async () => {
    const { top } = setUp();
    const onCreate = vi.fn();
    const picture = new Uint8Array([1]);
    const setPicture = vi.fn(async () => {});
    const takePicture = vi.fn(async () => picture);
    const tabs = { takePicture, setPicture, pictures: new Map() } as unknown as LevelTabs;
    const session = show(
      <CreateLevelModal
        entities={[top]}
        onCreate={onCreate}
        onClose={() => {}}
      />,
      { tabs },
    );
    expect(screen.getByLabelText<HTMLInputElement>('Name').value).toBe('Door');

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('door', 'Door', false));
    expect(session.create).toHaveBeenCalledWith([top], 'Door');
    expect(setPicture).toHaveBeenCalledWith('door', picture);
  });

  it('should close, and create nothing, while it waits for the picture', async () => {
    const { top } = setUp();
    let answer!: (picture: null) => void;
    const takePicture = vi.fn(() => new Promise<null>(resolve => (answer = resolve)));
    const tabs = { takePicture, pictures: new Map() } as unknown as LevelTabs;
    const onClose = vi.fn(() => cleanup());
    const session = show(
      <CreateLevelModal
        entities={[top]}
        onCreate={() => {}}
        onClose={onClose}
      />,
      { tabs },
    );
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(onClose).toHaveBeenCalled();

    answer(null);
    await new Promise(resolve => setTimeout(resolve));
    expect(session.create).not.toHaveBeenCalled();
  });

  it('should stay open and say why when it can’t be created', async () => {
    const { part } = setUp();
    const onClose = vi.fn();
    const session = show(
      <CreateLevelModal
        entities={[part]}
        onCreate={() => {}}
        onClose={onClose}
      />,
      {},
    );
    vi.spyOn(console, 'error').mockImplementation(() => {});
    session.create.mockRejectedValue(new Error('A part can’t become a level'));

    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    expect((await screen.findByRole('alert')).textContent).toBe('A part can’t become a level');
    expect(onClose).not.toHaveBeenCalled();
  });

  it('should offer to save it to My levels, as the last time', async () => {
    const { top } = setUp();
    const onCreate = vi.fn();
    const setSavesNewLevels = vi.fn();
    const myLevels = { savesNewLevels: true, setSavesNewLevels } as unknown as MyLevelsPanel;
    show(
      <MyLevelsContext.Provider value={myLevels}>
        <CreateLevelModal
          entities={[top]}
          onCreate={onCreate}
          onClose={() => {}}
        />
      </MyLevelsContext.Provider>,
      {},
    );
    const field = screen.getByLabelText<HTMLInputElement>(/^Also save to My levels/);
    expect(field.checked).toBe(true);
    fireEvent.click(field);
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    await waitFor(() => expect(onCreate).toHaveBeenCalledWith('door', 'Door', false));
    expect(setSavesNewLevels).toHaveBeenCalledWith(false);
  });
});
