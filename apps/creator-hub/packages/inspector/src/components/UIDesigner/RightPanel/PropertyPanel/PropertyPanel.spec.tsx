import { Provider } from 'react-redux';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entity } from '@dcl/ecs';

import { store } from '../../../../redux/store';
import { selectNode } from '../../../../redux/ui-designer';
import type * as StoreModule from '../../code/store';
import { PropertyPanel } from './PropertyPanel';
import type * as FieldConfigsModule from './field-configs';

const ROOT = vi.hoisted(() => ({
  entity: 7,
  type: 'UiEntity',
  name: 'Root',
  children: [],
  components: {},
}));

vi.mock('../../code/store', async importOriginal => {
  const original = await importOriginal<typeof StoreModule>();
  const state = { ...original.getSnapshot(), parsed: { root: ROOT } };
  return { ...original, useCodeState: () => state };
});

// The titles as another language shows them.
vi.mock('./field-configs', async importOriginal => {
  const original = await importOriginal<typeof FieldConfigsModule>();
  return {
    ...original,
    buildGroups: (...args: Parameters<typeof original.buildGroups>) =>
      original.buildGroups(...args).map(group => ({ ...group, title: `[${group.title}]` })),
  };
});

describe('when a group of properties is collapsed in another language', () => {
  beforeEach(() => {
    localStorage.clear();
    store.dispatch(selectNode({ node: 7 as Entity }));
  });
  afterEach(cleanup);

  it('should be saved under its id, not its translated title', () => {
    render(
      <Provider store={store}>
        <DndProvider backend={HTML5Backend}>
          <PropertyPanel />
        </DndProvider>
      </Provider>,
    );

    fireEvent.click(screen.getAllByText(/^\[.+\]$/)[0]);

    const saved = JSON.parse(localStorage.getItem('ui-designer:collapsed-groups') ?? '{}');
    expect(Object.keys(saved)).toHaveLength(1);
    expect(Object.keys(saved)[0]).not.toContain('[');
  });
});
