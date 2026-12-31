import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createEngineContext } from '../../lib/data-layer/host/utils/engine';
import type { Level, MyLevelsState } from '../../lib/sdk/levels';
import { EMPTY_STATE, NO_MY_LEVELS } from '../../lib/sdk/levels';
import { LevelPreview, LevelsTab } from '.';
import type { LevelsContextValue, MyLevelsPanel } from './context';
import { getMyCard, LevelsContext, MyLevelsContext } from './context';
import { createContextValue } from './Levels.testing';
import { GetVersionModal } from './GetVersionModal';
import { openLevelMenu } from './LevelMenu';
import { openBrokenLevelMenu, openMyLevelMenu } from './MyLevelMenu';

type Target = {
  canDrop: (item: unknown) => boolean;
  drop: (item: unknown) => void;
};
const mocks = vi.hoisted(() => ({ sdk: null as unknown, targets: [] as Target[] }));

vi.mock('../../hooks/sdk/useSdk', () => ({ useSdk: () => mocks.sdk }));
vi.mock('../../hooks/sdk/useSceneSdk', () => ({ useSceneSdk: () => mocks.sdk }));
vi.mock('react-dnd', () => ({
  useDrag: () => [{ isDragging: false }, () => {}],
  useDrop: (getSpec: () => Target) => {
    mocks.targets.push(getSpec());
    return [{ isOver: false }, () => {}];
  },
}));

const inScene = (id: string, name: string): [string, Level] => [
  id,
  {
    id,
    name,
    engine: createEngineContext().engine,
    parts: new Map([[512, { name }]]),
  } as unknown as Level,
];

const shared = (id: string, name: string) =>
  [id, { id, name, folder: id, parts: 3 }] as unknown as [
    string,
    MyLevelsState['levels'] extends ReadonlyMap<string, infer T> ? T : never,
  ];

/** My levels with or without the level of the scene, and how the two compare. */
const having = (isSame: boolean | undefined): Partial<MyLevelsState> =>
  isSame === undefined
    ? {}
    : { levels: new Map([shared('door', 'Door')]), isSame: new Map([['door', isSame]]) };

const BROKEN = { key: '~box', folder: 'box', name: 'Box', reason: 'Its files are damaged' };

const createPanel = (state: Partial<MyLevelsState> = {}): MyLevelsPanel => ({
  ...NO_MY_LEVELS,
  isLoaded: true,
  ...state,
  setIsShown: vi.fn(),
  place: vi.fn(async () => {}),
  save: vi.fn(async () => {}),
  drop: vi.fn(async () => {}),
  get: vi.fn(),
  rename: vi.fn(async () => {}),
  remove: vi.fn(),
  retry: vi.fn(async () => {}),
  hide: vi.fn(async () => {}),
  closeNotice: vi.fn(),
  setSavesNewLevels: vi.fn(),
});

function show(
  ui: React.ReactNode,
  panel: MyLevelsPanel | null,
  value: Partial<LevelsContextValue> = {},
) {
  const context: LevelsContextValue = {
    ...createContextValue(),
    state: { ...EMPTY_STATE, isLoaded: true, levels: new Map([inScene('door', 'Door')]) },
    ...value,
  };
  render(
    <LevelsContext.Provider value={context}>
      <MyLevelsContext.Provider value={panel}>{ui}</MyLevelsContext.Provider>
    </LevelsContext.Provider>,
  );
  return context;
}

const select = (selected: string) => ({ card: { ...createContextValue().card, selected } });
const getSection = () => within(screen.getByRole('region', { name: 'My levels' }));

beforeEach(() => {
  const { engine, components } = createEngineContext();
  mocks.targets = [];
  mocks.sdk = { engine, components, events: { on: vi.fn(), off: vi.fn() } };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('the section of My levels', () => {
  it('should not be there, nor the heads of the sections, where the host has no place for it', () => {
    show(<LevelsTab />, null);
    expect(screen.queryByRole('region')).toBeNull();
    expect(screen.getByRole('button', { name: /^Door/ })).toBeTruthy();
  });

  it('should say of each level whether this scene has it, and put what can’t be used last', () => {
    show(
      <LevelsTab />,
      createPanel({
        levels: new Map([shared('gate', 'Gate'), shared('door', 'Door'), shared('arch', 'Arch')]),
        failed: [{ id: 'bad', name: 'A broken one', reason: '`x` is missing' }],
        isSame: new Map([
          ['door', true],
          ['gate', false],
        ]),
      }),
    );
    expect(
      getSection()
        .getAllByRole('listitem')
        .map(card => within(card).getByRole('button').getAttribute('aria-label')),
    ).toEqual([
      'Arch, 3 parts',
      'Door, In this scene',
      'Gate, Changed here',
      'A broken one, Can’t be used, `x` is missing',
    ]);
  });

  it('should have a card for a level that can’t be used, and no bar over all of them', () => {
    const levels = new Map([shared('gate', 'Gate')]);
    const panel = createPanel({ levels, broken: [BROKEN] });
    show(<LevelsTab />, panel);
    const card = getSection().getByRole('button', {
      name: 'Box, Can’t be used, Its files are damaged',
    });
    fireEvent.doubleClick(card);
    expect(panel.place).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(screen.getByPlaceholderText(/^Search/), { target: { value: 'bo' } });
    expect(getSection().getAllByRole('listitem')).toHaveLength(1);
    expect(getSection().getByRole('button', { name: /^Box/ })).toBeTruthy();
  });

  it('should have the room of the other one while the scene has none, which can still get one', () => {
    const state = { ...EMPTY_STATE, isLoaded: true };
    const panel = createPanel({ levels: new Map([shared('gate', 'Gate')]) });
    const { startCreating } = show(<LevelsTab />, panel, { state });
    expect(screen.getAllByRole('region')).toHaveLength(1);
    expect(getSection().getByRole('button', { name: /^Gate/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Drop entities here to create one' })).toBeTruthy();
    mocks.targets[0].drop({ items: [512] });
    expect(startCreating).toHaveBeenCalledWith([512]);

    cleanup();
    show(<LevelsTab />, createPanel(), { state });
    expect(screen.getAllByRole('region')).toHaveLength(2);
  });

  it('should say on the card what got lost', () => {
    const notes = new Map([['door', 'It lost a reference']]);
    show(<LevelsTab />, createPanel({ levels: new Map([shared('door', 'Door')]), notes }));
    expect(getSection().getByRole('button', { name: /It lost a reference/ })).toBeTruthy();
  });

  it('should place a card with a double click or Enter, and not one that can’t be used', () => {
    const panel = createPanel({
      levels: new Map([shared('door', 'Door')]),
      failed: [{ id: 'bad', name: 'Bad', reason: 'why' }],
    });
    show(<LevelsTab />, panel);
    const card = getSection().getByRole('button', { name: /^Door/ });
    fireEvent.doubleClick(card);
    fireEvent.keyDown(card, { key: 'Enter' });
    fireEvent.keyDown(card, { key: 'Enter', repeat: true });
    fireEvent.doubleClick(getSection().getByRole('button', { name: /^Bad/ }));
    expect(vi.mocked(panel.place).mock.calls).toEqual([['door'], ['door']]);
  });

  it('should rename its own card, not the one of the scene with the same id', () => {
    const panel = createPanel({ levels: new Map([shared('door', 'Door')]) });
    const card = { ...createContextValue().card, renaming: getMyCard('door') };
    const { actions } = show(<LevelsTab />, panel, { card });
    const field = getSection().getByLabelText('Level name');
    fireEvent.change(field, { target: { value: 'Portal' } });
    fireEvent.keyDown(field, { key: 'Enter' });
    expect(panel.rename).toHaveBeenCalledWith('door', 'Portal');
    expect(actions.rename).not.toHaveBeenCalled();
  });

  it('should save a card of the scene that is dropped on it, and take none of its own', () => {
    const panel = createPanel();
    show(<LevelsTab />, panel);
    const own = { value: 'door', context: { isShared: true } };
    const other = { value: 'door', context: { isShared: false } };
    const target = mocks.targets.find(({ canDrop }) => {
      try {
        return canDrop(other);
      } catch {
        return false;
      }
    });
    expect(target?.canDrop(own)).toBe(false);
    target?.drop(other);
    expect(panel.drop).toHaveBeenCalledWith('door');
  });

  it('should fold, and search both sections', () => {
    const { setCard } = show(
      <LevelsTab />,
      createPanel({ levels: new Map([shared('gate', 'Gate')]) }),
    );
    fireEvent.click(getSection().getByRole('button', { name: /^My levels/ }));
    expect(setCard).toHaveBeenCalledWith({ isMineFolded: true });

    fireEvent.change(screen.getByPlaceholderText(/^Search/), { target: { value: 'gat' } });
    expect(getSection().getByRole('button', { name: /^Gate/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Door/ })).toBeNull();
    fireEvent.change(screen.getByPlaceholderText(/^Search/), { target: { value: 'zzz' } });
    expect(screen.getByText('No levels match your search.')).toBeTruthy();
  });

  it('should tell once where the custom items went', () => {
    const panel = createPanel({ hasNotice: true });
    show(<LevelsTab />, panel);
    expect(getSection().getByText(/Your custom items are now here/)).toBeTruthy();
    fireEvent.click(getSection().getByRole('button', { name: 'Got it' }));
    expect(panel.closeNotice).toHaveBeenCalled();
  });

  it('should be kept up to date only while it is on screen', () => {
    const panel = createPanel();
    show(<LevelsTab />, panel);
    expect(vi.mocked(panel.setIsShown).mock.calls).toEqual([[true]]);
    cleanup();
    expect(panel.setIsShown).toHaveBeenLastCalledWith(false);
  });
});

describe('the menus', () => {
  const event = () =>
    new MouseEvent('contextmenu', { clientX: 1, clientY: 1 }) as unknown as React.MouseEvent;

  it.each([
    ['not there', undefined, ['Save to My levels']],
    ['the same', true, []],
    ['different', false, ['Update in My levels', 'Get the version from My levels']],
  ])('should offer what a level of the scene needs: %s', async (_, isSame, expected) => {
    show(<LevelsTab />, createPanel(having(isSame)));
    openLevelMenu(event(), 'door');
    await screen.findByText('Duplicate');
    expect(screen.queryAllByText(/My levels$/, { selector: '[role=menuitem] *' }).length).toBe(
      expected.length,
    );
    for (const text of expected) expect(screen.getByText(text)).toBeTruthy();
  });

  it('should ask before one of My levels is deleted', async () => {
    const panel = createPanel({ levels: new Map([shared('gate', 'Gate')]) });
    show(<LevelsTab />, panel);
    openMyLevelMenu(event(), 'gate');
    fireEvent.click(await screen.findByText('Delete'));
    await waitFor(() => expect(panel.remove).toHaveBeenCalledWith('gate'));
  });
});

describe('a level that can’t be used', () => {
  it('should offer to try again and to delete it, in its menu', async () => {
    const panel = createPanel({ broken: [BROKEN] });
    show(<LevelsTab />, panel);
    const event = new MouseEvent('contextmenu') as unknown as React.MouseEvent;
    openBrokenLevelMenu(event, BROKEN.key);
    fireEvent.click(await screen.findByText('Try again'));
    await waitFor(() => expect(panel.retry).toHaveBeenCalledWith(BROKEN.key));
    openBrokenLevelMenu(event, BROKEN.key);
    fireEvent.click(await screen.findByText('Delete'));
    await waitFor(() => expect(panel.remove).toHaveBeenCalledWith(BROKEN.key));
  });

  it('should say why in the preview, and offer the same there', () => {
    const panel = createPanel({ broken: [BROKEN] });
    show(<LevelPreview />, panel, select(getMyCard(BROKEN.key)));
    expect(screen.getByText('Its files are damaged')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Hide' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(panel.retry).toHaveBeenCalledWith(BROKEN.key);
    expect(panel.remove).toHaveBeenCalledWith(BROKEN.key);
  });
});

describe('the preview', () => {
  it('should place one of My levels', () => {
    const panel = createPanel({ levels: new Map([shared('gate', 'Gate')]) });
    show(<LevelPreview />, panel, select(getMyCard('gate')));
    expect(screen.getByText('My levels · in all your scenes')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Place in scene' }));
    expect(panel.place).toHaveBeenCalledWith('gate');
  });

  it('should say why an item can’t be used, to try again or hide it', () => {
    const panel = createPanel({ failed: [{ id: 'bad', name: 'Bad', reason: '`x` is missing' }] });
    show(<LevelPreview />, panel, select(getMyCard('bad')));
    expect(screen.getByText('`x` is missing')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(panel.retry).toHaveBeenCalledWith('bad');
    expect(panel.hide).toHaveBeenCalledWith('bad');
  });

  it.each([
    [undefined, '1 part · Not placed yet', 'Save to My levels'],
    [true, '1 part · Not placed yet · also in My levels', null],
    [false, '1 part · Not placed yet · different in My levels', 'Update in My levels'],
  ])('should tell how a level of the scene compares: %s', (isSame, facts, button) => {
    const panel = createPanel(having(isSame));
    show(<LevelPreview />, panel, select('door'));
    expect(screen.getByText(facts)).toBeTruthy();
    if (!button) return expect(screen.queryByRole('button', { name: /My levels/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: button }));
    expect(panel.save).toHaveBeenCalledWith('door');
  });

  it.each([
    ['is there and not compared yet', { levels: new Map([shared('door', 'Door')]) }],
    ['is not known to be there yet', { isLoaded: false }],
  ])('should not save a level that %s', async (_, state) => {
    const panel = createPanel(state);
    show(
      <>
        <LevelPreview />
        <LevelsTab />
      </>,
      panel,
      select('door'),
    );
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Save to My levels' });
    expect(button.disabled).toBe(true);
    openLevelMenu(new MouseEvent('contextmenu') as unknown as React.MouseEvent, 'door');
    const item = await screen.findByRole('menuitem', { name: 'Save to My levels' });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(item);
    expect(panel.save).not.toHaveBeenCalled();
  });
});

describe('the dialog that gets the version from My levels', () => {
  it('should name the other levels that change with it', () => {
    show(
      <GetVersionModal
        id="door"
        name="Door"
        sceneName="Harbor"
        others={['Handle']}
        onGet={() => {}}
        onCancel={() => {}}
      />,
      createPanel(),
    );
    expect(screen.getByRole('dialog').textContent).toContain(
      'Door in Harbor changes to this one. What you changed on a single copy stays. It has Handle inside, which gets the version from My levels too.',
    );
  });
});
