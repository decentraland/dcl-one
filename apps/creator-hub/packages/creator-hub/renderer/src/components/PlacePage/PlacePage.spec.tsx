import { Provider } from 'react-redux';
import { MemoryRouter, Route, Routes } from 'react-router';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Place } from '/@/lib/places';
import { SceneToolError, sceneAdmins } from '/@/lib/sceneTools';
import { fetchPlaces } from '/@/modules/store/places';
import { flatten } from '/@/modules/store/translation/flatten';
import { en } from '/@/modules/store/translation/locales';
import { setCurrentLocale } from '/@/modules/store/translation/utils';

import { createTestStore } from '../../../tests/utils/testStore';
import { PlacePage, placeMenu } from './PlacePage';

const auth = { isSignedIn: true, isSigningIn: false, signIn: vi.fn() };
let analytics = false;

vi.mock('/@/hooks/useAuth', () => ({ useAuth: () => auth }));
vi.mock('/@/hooks/useFeatureFlags', () => ({
  useFeatureFlags: () => ({ isEnabled: () => analytics }),
}));
vi.mock('../Navbar', async importOriginal => ({
  ...((await importOriginal()) as object),
  Navbar: () => null,
}));
vi.mock('./sections/Overview', () => ({ OverviewSection: () => <p>overview section</p> }));
vi.mock('/@/lib/sceneTools', async importOriginal => ({
  ...((await importOriginal()) as object),
  sceneAdmins: { list: vi.fn(), add: vi.fn(), remove: vi.fn() },
}));

const GATE: Place = {
  key: 'world:plaza.dcl.eth@0,0',
  placeId: 'uuid-gate',
  kind: 'world',
  name: 'Gate',
  world: 'plaza.dcl.eth',
  base: { x: 0, y: 0 },
  parcels: ['0,0'],
  sceneIndex: 1,
  sceneCount: 1,
  landId: null,
  role: 'owner',
  entityId: 'bafkreigate',
  description: '',
  thumbnail: '',
  publishedAt: null,
  publishedBy: null,
  multiplayer: false,
};

const labels = (groups: ReturnType<typeof placeMenu>) =>
  groups.map(group => [group.label, group.items.map(item => item.label)]);

function renderPage(path: string, places: Place[] = [GATE]) {
  const store = createTestStore();
  store.dispatch(fetchPlaces.pending('seed'));
  store.dispatch(fetchPlaces.fulfilled(places, 'seed'));
  render(
    <Provider store={store as never}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route
            path="/places/:placeId/:section?"
            element={<PlacePage />}
          />
        </Routes>
      </MemoryRouter>
    </Provider>,
  );
}

describe('placeMenu', () => {
  beforeAll(() => setCurrentLocale('en', flatten(en)));

  describe('when the scene runs no Multiplayer Server', () => {
    it('should group the sections and leave the Multiplayer Server group out', () => {
      expect(labels(placeMenu(GATE, { analytics: false }))).toEqual([
        ['Performance', ['Overview', 'Earnings']],
        ['Moderation', ['Admins', 'Bans']],
        ['Live', ['Streaming and screens']],
        ['Setup', ['Settings']],
      ]);
    });
  });

  describe('when the scene runs a Multiplayer Server and Analytics is on', () => {
    it('should add Analytics and the server logs and storage', () => {
      const groups = labels(placeMenu({ ...GATE, multiplayer: true }, { analytics: true }));

      expect(groups[0]).toEqual(['Performance', ['Overview', 'Analytics', 'Earnings']]);
      expect(groups[3]).toEqual(['Multiplayer Server', ['Server logs', 'Storage']]);
    });
  });
});

describe('PlacePage', () => {
  beforeAll(() => setCurrentLocale('en', flatten(en)));

  beforeEach(() => {
    auth.isSignedIn = true;
    analytics = false;
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  describe('when signed out', () => {
    it('should offer to sign in', () => {
      auth.isSignedIn = false;
      renderPage('/places/uuid-gate');

      expect(screen.getByRole('button', { name: 'Sign In' })).toBeTruthy();
    });
  });

  describe('when the place is not one of the wallet', () => {
    it('should say it was not found and offer the way back to Places', () => {
      renderPage('/places/uuid-unknown');

      expect(screen.getByRole('heading', { name: 'Place not found' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Back to Places' })).toBeTruthy();
    });
  });

  describe('when opened by its key rather than its place id', () => {
    it('should show the place and its overview', () => {
      renderPage(`/places/${encodeURIComponent(GATE.key)}`);

      expect(screen.getByRole('heading', { level: 1, name: 'Gate' })).toBeTruthy();
      expect(screen.getByText('overview section')).toBeTruthy();
    });
  });

  describe('when asked for a section the scene does not have', () => {
    it('should open the overview instead', () => {
      renderPage('/places/uuid-gate/storage');

      const menu = screen.getByRole('navigation', { name: 'Place sections' });
      expect(
        within(menu).getByRole('link', { name: 'Overview' }).getAttribute('aria-current'),
      ).toBe('page');
      expect(within(menu).queryByRole('link', { name: 'Storage' })).toBeNull();
    });
  });

  describe('when the gatekeeper refuses the wallet', () => {
    it("should show the section read-only with the server's reason", async () => {
      vi.mocked(sceneAdmins.list).mockRejectedValue(new SceneToolError(403, 'Not an admin'));
      renderPage('/places/uuid-gate/admins');

      expect(
        await screen.findByText(
          "You can see this place, but you can't manage this here: Not an admin",
        ),
      ).toBeTruthy();
      expect(screen.queryByRole('button', { name: /add/i })).toBeNull();
    });
  });
});
