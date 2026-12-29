import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Entity } from '@dcl/ecs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { askToSaveBlueprint, hasUnsavedBlueprint } from '../../lib/logic/unsaved-blueprint';
import type { Documents, DocumentsState } from '../../lib/sdk/blueprints';
import { BlueprintsContext } from './context';
import { DocumentBar } from './DocumentBar';
import { TabBar } from './TabBar';
import { createContextValue } from './Blueprints.testing';
import { useTabs } from './useTabs';

vi.mock('../../hooks/sdk/useSdk', () => ({ useSdk: () => undefined }));
vi.mock('../../hooks/sdk/useSceneSdk', () => ({ useSceneSdk: () => undefined }));
vi.mock('./useSceneName', () => ({ useSceneName: () => 'Castle' }));
// The panels that are hidden, of which the UI designer is one.
vi.mock('../../redux/hooks', () => ({ useAppSelector: () => ({ ui_designer: true }) }));

const run = async (edit: () => Promise<unknown>) => void (await edit().catch(() => {}));

/** Open blueprints that only remember what is done to them. */
function createFakeDocuments(state: Partial<DocumentsState>) {
  let current: DocumentsState = { tabs: [], active: null, pictures: new Map(), ...state };
  const listeners = new Set<() => void>();
  const update = (next: Partial<DocumentsState>) => {
    current = { ...current, ...next };
    listeners.forEach(listener => listener());
  };
  return {
    getState: () => current,
    getActive: () => null,
    getAll: () => [],
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isDirty: async (id: string) => !!current.tabs.find(tab => tab.id === id)?.isDirty,
    restore: vi.fn(async () => {}),
    open: vi.fn(async (_id: string, _top?: Entity) => {}),
    activate: vi.fn(async (active: string | null) => update({ active })),
    discard: vi.fn((_id: string) => {}),
    save: vi.fn(async (id: string) =>
      update({ tabs: current.tabs.map(tab => (tab.id === id ? { ...tab, isDirty: false } : tab)) }),
    ),
    close: vi.fn(async (id: string) =>
      update({ tabs: current.tabs.filter(tab => tab.id !== id), active: null }),
    ),
  };
}

function Editor({ documents }: { documents: ReturnType<typeof createFakeDocuments> }) {
  const { tabs, dialog } = useTabs({
    documents: documents as unknown as Documents,
    isLoaded: true,
    run,
  });
  return (
    <BlueprintsContext.Provider value={{ ...createContextValue(), tabs, run }}>
      <TabBar />
      <DocumentBar />
      <input aria-label="Height" />
      <button onClick={() => tabs?.leaveToPlay(() => (document.title = 'playing'))}>Play</button>
      {dialog}
    </BlueprintsContext.Provider>
  );
}

const TABS = [
  { id: 'door', name: 'Door', isDirty: false, from: null },
  { id: 'gate', name: 'Gate', isDirty: true, from: 'door' },
];

const open = (active: string | null) => {
  const documents = createFakeDocuments({ tabs: TABS, active });
  render(<Editor documents={documents} />);
  return documents;
};
const click = (name: string) =>
  act(async () => void fireEvent.click(screen.getByRole('button', { name })));

/** Chooses in the question about what is not saved. */
const choose = async (name: string) => {
  const dialog = await screen.findByRole('dialog');
  await act(async () => void fireEvent.click(within(dialog).getByRole('button', { name })));
};

describe('the tabs of open blueprints', () => {
  beforeEach(() => void (document.title = ''));
  afterEach(cleanup);

  it('should say what is open, on screen and not saved', () => {
    open('gate');
    expect(screen.getAllByRole('tab').map(tab => tab.textContent)).toEqual([
      'Castle',
      'Door',
      'Gate',
    ]);
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe('Gate');
    expect(screen.getByRole('button', { name: 'Close Gate, not saved' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Close Door' })).toBeTruthy();
  });

  it('should say how the one on screen was opened, and go back that way', async () => {
    const documents = open('gate');
    const path = screen.getByRole('navigation');
    expect(
      within(path)
        .getAllByRole('button')
        .map(step => step.textContent),
    ).toEqual(['', 'Castle', 'Door']);
    expect(path.querySelector('[aria-current="page"]')?.textContent).toBe('Gate');

    await click('Castle');
    expect(documents.activate).toHaveBeenCalledWith(null);
    expect(documents.close).not.toHaveBeenCalled();
  });

  it('should close the one on screen on the way to the one it was opened from', async () => {
    open('gate');
    await click('Door');
    expect(screen.getByRole('dialog').textContent).toContain('Save changes to Gate?');
  });

  it('should offer to discard only what is not saved', async () => {
    const documents = open('gate');
    expect(screen.getByRole('status').textContent).toContain('Not saved');
    await click('Discard');
    expect(documents.discard).toHaveBeenCalledWith('gate');

    cleanup();
    open('door');
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
  });

  it('should be reachable with the arrow keys', () => {
    open(null);
    const [scene, door, gate] = screen.getAllByRole('tab');
    scene.focus();
    fireEvent.keyDown(scene, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(door);
    fireEvent.keyDown(door, { key: 'End' });
    expect(document.activeElement).toBe(gate);
    fireEvent.keyDown(gate, { key: 'ArrowRight' });
    expect(document.activeElement).toBe(scene);
  });

  it('should close one that is saved without a question', async () => {
    const documents = open('door');
    await click('Back to Castle');
    expect(documents.close).toHaveBeenCalledWith('door');
  });

  it.each([
    ['Save', ['gate'], ['gate']],
    ['Don’t save', [], ['gate']],
    ['Cancel', [], []],
  ])('should ask about one that is not saved: %s', async (answer, saved, closed) => {
    const documents = open('gate');
    const tab = screen.getByRole('tab', { name: 'Gate' });
    fireEvent(tab, new MouseEvent('auxclick', { button: 1, bubbles: true }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Save changes to Gate?');
    expect(documents.close).not.toHaveBeenCalled();
    const buttons = [...dialog.querySelectorAll('button')];
    await act(async () => void fireEvent.click(buttons.find(b => b.textContent === answer)!));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(documents.save.mock.calls.flat()).toEqual(saved);
    expect(documents.close.mock.calls.flat()).toEqual(closed);
  });

  it('should save and close with the keyboard, also from a field, after it let go', async () => {
    const documents = open('gate');
    const field = screen.getByLabelText('Height');
    const order: string[] = [];
    field.addEventListener('blur', () => order.push('blur'));
    documents.save.mockImplementationOnce(async () => void order.push('save'));
    field.focus();
    const event = new KeyboardEvent('keydown', {
      key: 's',
      metaKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => void field.dispatchEvent(event));
    expect(order).toEqual(['blur', 'save']);
    expect(event.defaultPrevented).toBe(true);

    fireEvent.keyDown(document.body, { key: 'w', ctrlKey: true });
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });

  it('should leave the keys alone while the scene is on screen', () => {
    const documents = open(null);
    const isLeft = fireEvent.keyDown(document.body, { key: 's', metaKey: true });
    expect(isLeft).toBe(true);
    expect(documents.save).not.toHaveBeenCalled();
  });

  it.each([
    ['Save', true],
    ['Don’t save', true],
    ['Cancel', false],
  ])('should tell the host whether to play: %s', async (answer, isPlaying) => {
    const documents = open('gate');
    expect(hasUnsavedBlueprint()).toBe(true);
    let answered: Promise<boolean>;
    act(() => void (answered = askToSaveBlueprint()));
    await choose(answer);
    expect(await answered!).toBe(isPlaying);
    expect(documents.save).toHaveBeenCalledTimes(answer === 'Save' ? 1 : 0);
  });

  it('should not let the host play when saving fails', async () => {
    const documents = open('gate');
    documents.save.mockRejectedValueOnce(new Error('disk full'));
    let answered: Promise<boolean>;
    act(() => void (answered = askToSaveBlueprint()));
    await choose('Save');
    expect(await answered!).toBe(false);
  });

  it('should let the host play at once while the scene or a saved blueprint is on screen', async () => {
    open('door');
    expect(hasUnsavedBlueprint()).toBe(false);
    expect(await askToSaveBlueprint()).toBe(true);
    cleanup();
    expect(hasUnsavedBlueprint()).toBe(false);
  });

  it('should play the scene once the question is answered', async () => {
    const documents = open('gate');
    await click('Play');
    expect(document.title).toBe('');
    await choose('Save');
    await waitFor(() => expect(document.title).toBe('playing'));
    expect(documents.save).toHaveBeenCalledWith('gate');
    expect(documents.activate).toHaveBeenCalledWith(null);
  });
});
