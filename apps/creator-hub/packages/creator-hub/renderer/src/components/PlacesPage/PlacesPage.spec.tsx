import { Provider } from 'react-redux';
import { MemoryRouter, Route, Routes } from 'react-router';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EmptyHolding, Place } from '/@/lib/places';
import { fetchStorageStats } from '/@/modules/store/management/slice';
import {
  actions as placesActions,
  fetchCatalogue,
  fetchEmptyHoldings,
  fetchPlaces,
} from '/@/modules/store/places';
import { flatten } from '/@/modules/store/translation/flatten';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';

import { createTestStore } from '../../../tests/utils/testStore';
import { PlacesPage } from './PlacesPage';

const auth = { isSignedIn: true, isSigningIn: false, signIn: vi.fn(), wallet: undefined };

vi.mock('/@/hooks/useAuth', () => ({ useAuth: () => auth }));
vi.mock('/@/hooks/useFeatureFlags', () => ({
  useFeatureFlags: () => ({ isEnabled: () => false }),
}));
vi.mock('../Navbar', async importOriginal => ({
  ...((await importOriginal()) as object),
  Navbar: () => null,
}));

const place = (overrides: Partial<Place>): Place => ({
  key: 'world:plaza.dcl.eth@0,0',
  placeId: null,
  kind: 'world',
  name: 'Gate',
  world: 'plaza.dcl.eth',
  base: { x: 0, y: 0 },
  parcels: ['0,0'],
  landId: null,
  role: 'owner',
  entityId: 'bafkreigate',
  description: '',
  thumbnail: '',
  publishedAt: null,
  publishedBy: null,
  multiplayer: true,
  ...overrides,
});

const GATE = place({});
const MARKET = place({
  key: 'world:plaza.dcl.eth@10,0',
  name: 'Market',
  base: { x: 10, y: 0 },
  role: 'collaborator',
  multiplayer: false,
});
const FARM = place({
  key: 'land:-10,20',
  kind: 'land',
  name: 'Farm',
  world: null,
  base: { x: -10, y: 20 },
  parcels: ['-10,20', '-10,21'],
  landId: '-10,20',
  role: 'land_manager',
  multiplayer: false,
});

const EMPTY_WORLD: EmptyHolding = {
  key: 'world:quiet.dcl.eth',
  kind: 'world',
  name: 'quiet.dcl.eth',
  role: 'owner',
  path: '/places/world/quiet.dcl.eth',
};
const EMPTY_LAND: EmptyHolding = {
  key: 'land:5,5',
  kind: 'land',
  name: '5,5',
  role: 'owner',
  path: '/places/land/5,5',
};

function renderPage(
  places: Place[] = [GATE, MARKET, FARM],
  holdings: EmptyHolding[] = [],
  { holdingsRead = true } = {},
) {
  const store = createTestStore();
  const args = { address: '0xdead', places, lands: [] };
  store.dispatch(fetchEmptyHoldings.pending('seed', args));
  if (holdingsRead) store.dispatch(fetchEmptyHoldings.fulfilled(holdings, 'seed', args));
  store.dispatch(fetchPlaces.pending('seed'));
  store.dispatch(fetchPlaces.fulfilled(places, 'seed'));
  store.dispatch(fetchCatalogue.pending('seed', places));
  store.dispatch(
    fetchCatalogue.fulfilled(
      [
        {
          id: 'uuid-gate',
          world: true,
          world_name: 'plaza.dcl.eth',
          base_position: '0,0',
          user_count: 3,
        },
      ],
      'seed',
      places,
    ),
  );
  render(
    <Provider store={store as never}>
      <MemoryRouter initialEntries={['/places']}>
        <Routes>
          <Route
            path="/places"
            element={<PlacesPage />}
          />
          <Route
            path="/places/:placeId"
            element={<p>Place page</p>}
          />
          <Route
            path="/places/world/:name"
            element={<p>World page</p>}
          />
        </Routes>
      </MemoryRouter>
    </Provider>,
  );
  return store;
}

const rowNames = () =>
  screen
    .getAllByRole('row')
    .slice(1)
    .map(row => within(row).getAllByRole('link')[0].textContent);

describe('PlacesPage', () => {
  beforeAll(() => setCurrentLocale('en', flatten(en)));

  beforeEach(() => {
    auth.isSignedIn = true;
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  describe('when signed out', () => {
    it('should offer to sign in and say why', () => {
      auth.isSignedIn = false;
      renderPage();

      expect(screen.getByText('Sign in to see your places')).toBeTruthy();
      expect(screen.queryByRole('table')).toBeNull();
    });
  });

  describe('when the wallet has no published scene', () => {
    it('should say how a place shows up', () => {
      renderPage([]);

      expect(screen.getByText('No places yet')).toBeTruthy();
    });
  });

  describe('when the wallet has no published scene and its Worlds and LAND are still read', () => {
    it('should wait for them before saying it has no places', () => {
      renderPage([], [], { holdingsRead: false });

      expect(screen.queryByText('No places yet')).toBeNull();
    });
  });

  describe('when the wallet has no published scene and its Worlds and LAND are read again', () => {
    it('should keep the empty state on screen instead of the loader', () => {
      const store = renderPage([]);
      const args = { address: '0xdead', places: [], lands: [] };
      act(() => {
        store.dispatch(fetchEmptyHoldings.pending('again', args));
      });

      expect(screen.getByText('No places yet')).toBeTruthy();
    });
  });

  describe('when the Worlds the wallet may only stream to cannot be read', () => {
    it('should keep the places and say some could not be listed', () => {
      const store = renderPage([GATE]);
      act(() => {
        store.dispatch(placesActions.streamOnlyRead(false));
      });

      expect(rowNames()).toEqual(['Gate']);
      expect(screen.getByText('Some Worlds and LAND could not be listed.')).toBeTruthy();
    });
  });

  describe('when the wallet has no published scene and its Worlds and LAND cannot be read', () => {
    it('should say so beside the empty state, with a way to try again', () => {
      const store = renderPage([]);
      const args = { address: '0xdead', places: [], lands: [] };
      act(() => {
        store.dispatch(fetchEmptyHoldings.pending('failed', args));
        store.dispatch(fetchEmptyHoldings.rejected(new Error('names down'), 'failed', args));
      });

      expect(screen.getByText('No places yet')).toBeTruthy();
      expect(screen.getByText('Some Worlds and LAND could not be listed.')).toBeTruthy();
    });
  });

  describe('when reading the loaded list again fails', () => {
    it('should keep the list and say it may be out of date', () => {
      const store = renderPage([GATE]);
      act(() => {
        store.dispatch(fetchPlaces.pending('again'));
        store.dispatch(fetchPlaces.rejected(new Error('down'), 'again'));
      });

      expect(rowNames()).toEqual(['Gate']);
      expect(
        screen.getByText('Your places could not be read again, so this list may be out of date.'),
      ).toBeTruthy();
    });
  });

  describe('when the places are loaded', () => {
    it('should list the places by name while no visitors are known', () => {
      renderPage();

      expect(rowNames()).toEqual(['Farm', 'Gate', 'Market']);
    });

    it("should show each place's role and its world, without the scene's number in it", () => {
      renderPage();
      const gate = screen.getByRole('row', { name: /Gate/ });

      expect(within(gate).getByText('Owner')).toBeTruthy();
      expect(within(gate).getByText('plaza.dcl.eth · Multiplayer Server')).toBeTruthy();
    });

    it('should leave the Creator Fund out of the list', () => {
      renderPage();

      expect(screen.queryByRole('columnheader', { name: /Creator Fund/ })).toBeNull();
      expect(screen.queryByText(/Creator Fund/)).toBeNull();
    });

    it('should open the place when anywhere on its row is clicked', () => {
      renderPage();

      fireEvent.click(within(screen.getByRole('row', { name: /Gate/ })).getByText('Owner'));

      expect(screen.getByText('Place page')).toBeTruthy();
    });

    it('should not open the place when its pin is pressed', () => {
      renderPage();

      fireEvent.click(screen.getByRole('button', { name: 'Pin Gate' }));

      expect(screen.queryByText('Place page')).toBeNull();
    });

    it('should ask before unpublishing a place from its row menu', () => {
      renderPage();

      fireEvent.click(screen.getByRole('button', { name: 'Options for Gate' }));
      fireEvent.click(screen.getByRole('menuitem', { name: 'Unpublish scene' }));

      expect(screen.getByRole('dialog', { name: 'Unpublish Gate?' })).toBeTruthy();
      expect(screen.queryByText('Place page')).toBeNull();
    });

    it('should link a place the catalogue lists by its place id', () => {
      renderPage();

      expect(screen.getByRole('link', { name: 'Gate' }).getAttribute('href')).toBe(
        '/places/uuid-gate',
      );
    });

    it('should say how many places the list shows, with no filter picked', () => {
      renderPage();

      expect(screen.getByText('3 places')).toBeTruthy();
      expect(
        within(screen.getByRole('group', { name: 'Filter by' }))
          .getAllByRole('button')
          .map(button => [button.textContent, button.getAttribute('aria-pressed')]),
      ).toEqual([
        ['Worlds', 'false'],
        ['Genesis City', 'false'],
        ['Pinned', 'false'],
      ]);
    });

    it('should offer to pin each place with a toggle button named after it', () => {
      renderPage();

      expect(screen.getByRole('button', { name: 'Pin Gate' }).getAttribute('aria-pressed')).toBe(
        'false',
      );
    });

    it('should total the people in the places right now', () => {
      renderPage();

      expect(screen.getByText('3 people')).toBeTruthy();
    });
  });

  describe('when the Genesis City filter is picked', () => {
    it('should list only the Genesis City places', () => {
      renderPage();

      fireEvent.click(screen.getByRole('button', { name: 'Genesis City' }));

      expect(rowNames()).toEqual(['Farm']);
      expect(screen.getByText('1 place')).toBeTruthy();
    });

    it('should show every place again when the filter is pressed a second time', () => {
      renderPage();

      fireEvent.click(screen.getByRole('button', { name: 'Genesis City' }));
      fireEvent.click(screen.getByRole('button', { name: 'Genesis City' }));

      expect(rowNames()).toEqual(['Farm', 'Gate', 'Market']);
    });
  });

  describe('when the Pinned filter has nothing', () => {
    it('should say no place matches', () => {
      renderPage();

      fireEvent.click(screen.getByRole('button', { name: 'Pinned' }));

      expect(screen.getByText('No place matches this filter.')).toBeTruthy();
    });
  });

  describe('when the wallet holds a World and a LAND with nothing published', () => {
    it('should list them after the places, by name, with no visitors', () => {
      renderPage([GATE], [EMPTY_WORLD, EMPTY_LAND]);
      expect(rowNames()).toEqual(['Gate', '5,5', 'quiet.dcl.eth']);
      const row = screen.getByRole('row', { name: /quiet\.dcl\.eth/ });
      expect(within(row).getByText('World · nothing published')).toBeTruthy();
      expect(within(row).queryByRole('button', { name: /pin/i })).toBeNull();
    });

    it('should open the World page when its row is clicked', () => {
      renderPage([GATE], [EMPTY_WORLD]);
      fireEvent.click(screen.getByText('World · nothing published'));
      expect(screen.getByText('World page')).toBeTruthy();
    });

    it('should keep only the empty World under the Worlds filter, and neither under Pinned', () => {
      renderPage([FARM], [EMPTY_WORLD, EMPTY_LAND]);
      fireEvent.click(screen.getByRole('button', { name: 'Worlds' }));
      expect(rowNames()).toEqual(['quiet.dcl.eth']);
      fireEvent.click(screen.getByRole('button', { name: 'Pinned' }));
      expect(screen.queryByRole('row', { name: /quiet|5,5/ })).toBeNull();
    });

    it('should show the list, not the empty state, when there are no places', () => {
      renderPage([], [EMPTY_WORLD]);
      expect(rowNames()).toEqual(['quiet.dcl.eth']);
    });
  });

  describe("when the account's part differs by place", () => {
    it('should tag a tenant, name a LAND manager and a lessor, and offer Unpublish to no streamer, lessor or scene admin', async () => {
      renderPage([
        { ...FARM, key: 'land:1,1', name: 'Rented', landId: '1,1', role: 'tenant' },
        { ...FARM, key: 'land:2,2', name: 'Leased out', landId: '2,2', role: 'lessor' },
        FARM,
        {
          ...GATE,
          key: 'world:stage.dcl.eth@0,0',
          name: 'Stage',
          world: 'stage.dcl.eth',
          role: 'streamer',
        },
        { ...FARM, key: 'land:9,9', name: 'Helper', landId: null, role: 'admin' },
      ]);

      const role = (name: string) => within(screen.getByRole('row', { name: new RegExp(name) }));
      expect(role('Rented').getByText('Tenant')).toBeTruthy();
      expect(role('Leased out').getByText('Lessor')).toBeTruthy();
      expect(role('Farm').getByText('LAND manager')).toBeTruthy();
      expect(role('Stage').getByText('Streamer')).toBeTruthy();
      expect(role('Helper').getByText('Admin')).toBeTruthy();
      fireEvent.click(role('Rented').getByRole('button', { name: 'Options for Rented' }));
      expect(screen.getByRole('menuitem', { name: 'Unpublish scene' })).toBeTruthy();
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      for (const name of ['Leased out', 'Stage', 'Helper']) {
        fireEvent.click(role(name).getByRole('button', { name: `Options for ${name}` }));
        expect(screen.queryByRole('menuitem', { name: 'Unpublish scene' })).toBeNull();
        fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
      }
    });
  });

  describe('when the Worlds and LAND with nothing published cannot be listed', () => {
    it('should keep the places, say so and read again on Try again', async () => {
      const store = renderPage([GATE]);
      const args = { address: '0xdead', places: [GATE], lands: [] };
      act(() => {
        store.dispatch(fetchEmptyHoldings.pending('failed', args));
        store.dispatch(fetchEmptyHoldings.rejected(new Error('names down'), 'failed', args));
      });

      expect(screen.getByText('Some Worlds and LAND could not be listed.')).toBeTruthy();
      expect(rowNames()).toEqual(['Gate']);
      const before = store.getState().places.requestId;
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(store.getState().places.requestId).not.toBe(before);
    });
  });

  describe('when the places the wallet is an admin of cannot be listed', () => {
    it('should keep the places, say so and read again on Try again', () => {
      const store = renderPage([GATE]);
      act(() => {
        store.dispatch(placesActions.adminsRead(false));
      });

      expect(screen.getByText('The places you are an admin of could not be listed.')).toBeTruthy();
      expect(rowNames()).toEqual(['Gate']);
      const before = store.getState().places.requestId;
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(store.getState().places.requestId).not.toBe(before);
    });

    it('should say so beside the empty state when nothing else is listed', () => {
      const store = renderPage([]);
      act(() => {
        store.dispatch(placesActions.adminsRead(false));
      });

      expect(screen.getByText('The places you are an admin of could not be listed.')).toBeTruthy();
    });
  });

  describe('when the Worlds storage budget is known', () => {
    const stats = { usedSpace: '2097152', maxAllowedSpace: '10485760' } as never;

    it('should show it while the list has Worlds', () => {
      const store = renderPage();
      act(() => {
        store.dispatch(fetchStorageStats.pending('seed', { address: '0xdead' }));
        store.dispatch(fetchStorageStats.fulfilled(stats, 'seed', { address: '0xdead' }));
      });
      expect(screen.getByText('Space Used')).toBeTruthy();
    });

    it('should leave it out of the Genesis City filter', () => {
      const store = renderPage();
      act(() => {
        store.dispatch(fetchStorageStats.pending('seed', { address: '0xdead' }));
        store.dispatch(fetchStorageStats.fulfilled(stats, 'seed', { address: '0xdead' }));
      });
      expect(screen.getByText('Space Used')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Genesis City' }));
      expect(screen.queryByText('Space Used')).toBeNull();
    });
  });
});
