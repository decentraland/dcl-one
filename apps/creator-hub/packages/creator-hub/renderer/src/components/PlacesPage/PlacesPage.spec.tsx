import { Provider } from 'react-redux';
import { MemoryRouter } from 'react-router';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CreatorFundPlace } from '/shared/types/creator-fund';
import type { Place } from '/@/lib/places';
import { fetchCatalogue, fetchFundPlaces, fetchPlaces } from '/@/modules/store/places';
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
  sceneIndex: 1,
  sceneCount: 2,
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
  sceneIndex: 2,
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
  sceneIndex: 1,
  sceneCount: 1,
  landId: '-10,20',
  role: 'land_manager',
  multiplayer: false,
});

const FUND: CreatorFundPlace = {
  id: 'fund-1',
  title: 'Gate',
  image: null,
  world: true,
  world_name: 'plaza.dcl.eth',
  base_position: '0,0',
  positions: ['0,0'],
  owner: null,
  role: 'owner',
  status: 'not_eligible',
  reasons: ['terms_outdated'],
  payout: null,
};

function renderPage(places: Place[] = [GATE, MARKET, FARM]) {
  const store = createTestStore();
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
  store.dispatch(fetchFundPlaces.pending('seed'));
  store.dispatch(fetchFundPlaces.fulfilled({ cycle: null, places: [FUND] } as never, 'seed'));
  render(
    <Provider store={store as never}>
      <MemoryRouter>
        <PlacesPage />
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

  describe('when the places are loaded', () => {
    it('should list the places that need the creator first', () => {
      renderPage();

      expect(rowNames()).toEqual(['Gate', 'Farm', 'Market']);
    });

    it("should show each place's role, where it is, and what needs the creator", () => {
      renderPage();
      const gate = screen.getAllByRole('row')[1];

      expect(within(gate).getByText('Owner')).toBeTruthy();
      expect(
        within(gate).getByText('plaza.dcl.eth · scene 1 of 2 · Multiplayer Server'),
      ).toBeTruthy();
      expect(within(gate).getByText('Not eligible')).toBeTruthy();
      expect(within(gate).getByText('Accept the updated Program Terms')).toBeTruthy();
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

      expect(rowNames()).toEqual(['Gate', 'Farm', 'Market']);
    });
  });

  describe('when the Pinned filter has nothing', () => {
    it('should say no place matches', () => {
      renderPage();

      fireEvent.click(screen.getByRole('button', { name: 'Pinned' }));

      expect(screen.getByText('No place matches this filter.')).toBeTruthy();
    });
  });
});
