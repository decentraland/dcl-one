import { describe, it, expect, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { BODY_SHAPE_B } from '../../../lib/logic/wearables';
import { WearableFlyout } from './WearableFlyout';
import type * as Catalog from './catalog';

const HAT_URN = 'urn:decentraland:matic:collections-v2:0xabc:4';

vi.mock('./catalog', async importOriginal => ({
  ...(await importOriginal<typeof Catalog>()),
  resolveWearables: vi.fn(async (urns: string[]) =>
    urns.map(id =>
      id === HAT_URN ? { id, name: 'Rabbit Ears', category: 'hat', source: 'catalog' } : undefined,
    ),
  ),
  fetchBaseWearables: vi.fn(async () => []),
  searchCatalogWearables: vi.fn(async () => []),
}));

function renderFlyout(onSelect = vi.fn()) {
  const anchor = document.createElement('div');
  document.body.appendChild(anchor);
  render(
    <WearableFlyout
      open
      anchor={anchor}
      category="upper_body"
      bodyShape={BODY_SHAPE_B}
      mandatory={false}
      sceneWearables={[]}
      onSelect={onSelect}
      onClear={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  return onSelect;
}

describe('WearableFlyout', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
  });

  describe('when a URN of another slot is pasted into the Upper Body picker', () => {
    it('should say where it goes, and put it on in its own slot', async () => {
      const onSelect = renderFlyout();
      fireEvent.change(screen.getByLabelText(/Search by name/), { target: { value: HAT_URN } });
      const tile = await screen.findByRole('button', { name: /Rabbit Ears/ });
      expect(tile.textContent).toContain('Goes to Hat');
      fireEvent.click(tile);
      expect(onSelect).toHaveBeenCalledWith({ id: HAT_URN, category: 'hat' });
    });
  });

  describe('when a URN no catalog knows is pasted', () => {
    it('should put it on without a slot, so it replaces nothing', async () => {
      const unknown = 'urn:decentraland:matic:collections-v2:0xdef:9';
      const onSelect = renderFlyout();
      fireEvent.change(screen.getByLabelText(/Search by name/), { target: { value: unknown } });
      const tile = await screen.findByRole('button', { name: /^9/ });
      expect(tile.textContent).toContain('Slot unknown');
      fireEvent.click(tile);
      expect(onSelect).toHaveBeenCalledWith({ id: unknown, category: undefined });
    });
  });

  describe('when a .glb path that names its slot is pasted', () => {
    it('should put it on in the slot its name gives', () => {
      const onSelect = renderFlyout();
      fireEvent.change(screen.getByLabelText(/Search by name/), {
        target: { value: 'assets/wearables/cap_hat.glb' },
      });
      fireEvent.click(screen.getByRole('button', { name: /cap/ }));
      expect(onSelect).toHaveBeenCalledWith({
        id: 'assets/wearables/cap_hat.glb',
        category: 'hat',
      });
    });
  });

  describe('when the picker opens', () => {
    it('should offer None first, to empty the slot', () => {
      renderFlyout();
      expect(screen.getByRole('button', { name: 'None' })).toBeTruthy();
    });
  });
});
