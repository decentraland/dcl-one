import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';
import { Item } from 'react-contexify';
import { Provider } from 'react-redux';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { store } from '../../redux/store';

import { Tree } from './Tree';

const TestTree = Tree<string>();
const CHILDREN = ['Door', 'Lamp', 'Crate'];

/** Draws a list of three rows under one, and returns what the rows were asked for. */
function renderTree() {
  const asked: string[] = [];
  const onDuplicate = vi.fn();
  // It uses a hook, as the menu of the scene's entities does.
  const getExtraContextMenu = (value: string) => {
    const [label] = useState(`Only for ${value}`);
    asked.push(value);
    return <Item>{label}</Item>;
  };
  render(
    <Provider store={store}>
      <DndProvider backend={HTML5Backend}>
        <TestTree
          value="Scene"
          getId={value => value}
          getLabel={value => value}
          getChildren={value => (value === 'Scene' ? CHILDREN : [])}
          getSelectedItems={() => []}
          getExtraContextMenu={getExtraContextMenu}
          isOpen={() => true}
          isSelected={() => false}
          isHidden={() => false}
          onSelect={vi.fn()}
          onDoubleSelect={vi.fn()}
          onSetOpen={vi.fn()}
          onDrop={vi.fn()}
          onRename={vi.fn()}
          onAddChild={vi.fn()}
          onRemove={vi.fn()}
          onDuplicate={onDuplicate}
          renderActionArea={() => null}
        />
      </DndProvider>
    </Provider>,
  );
  return { asked, onDuplicate };
}

describe('Tree', () => {
  afterEach(cleanup);

  it('should make no menu for the rows until one is opened', () => {
    const { asked } = renderTree();
    expect(screen.getByText('Lamp')).toBeTruthy();
    expect(asked).toEqual([]);
  });

  it('should open the menu of a row on the first right click, and make no other', () => {
    const { asked, onDuplicate } = renderTree();
    fireEvent.contextMenu(screen.getByText('Lamp'));
    expect(screen.getByText('Only for Lamp')).toBeTruthy();
    expect(new Set(asked)).toEqual(new Set(['Lamp']));

    fireEvent.click(screen.getByText(/Duplicate/));
    expect(onDuplicate).toHaveBeenCalledWith('Lamp');
  });

  it('should open the menu of another row after that', () => {
    renderTree();
    fireEvent.contextMenu(screen.getByText('Lamp'));
    fireEvent.contextMenu(screen.getByText('Door'));
    expect(screen.getByText('Only for Door')).toBeTruthy();
  });
});
