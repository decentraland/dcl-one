import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { DndProvider } from 'react-dnd';
import { HTML5Backend } from 'react-dnd-html5-backend';

import Palette from './Palette';

const mocks = vi.hoisted(() => ({ filename: null as string | null, mobileHud: false }));

vi.mock('../code/store', () => ({
  useCodeState: () => ({ roots: [], filename: mocks.filename }),
}));
vi.mock('../../../redux/hooks', () => ({ useAppSelector: () => mocks.mobileHud }));

function getNodes() {
  render(
    <DndProvider backend={HTML5Backend}>
      <Palette />
    </DndProvider>,
  );
  return within(screen.getByRole('region', { name: 'Nodes' })).getAllByLabelText(/^Add /);
}

describe('Palette', () => {
  afterEach(() => {
    cleanup();
    mocks.filename = null;
    mocks.mobileHud = false;
  });

  it('should disable every node while there is no GUI', () => {
    for (const node of getNodes()) {
      expect(node.getAttribute('aria-disabled')).toBe('true');
      expect(node.classList.contains('disabled')).toBe(true);
    }
  });

  it('should enable the nodes when a GUI is open', () => {
    mocks.filename = 'src/ui/hud.tsx';
    for (const node of getNodes()) expect(node.getAttribute('aria-disabled')).toBe('false');
  });

  it('should disable the nodes while the MobileHUD is selected', () => {
    mocks.filename = 'src/ui/hud.tsx';
    mocks.mobileHud = true;
    for (const node of getNodes()) expect(node.getAttribute('aria-disabled')).toBe('true');
  });
});
