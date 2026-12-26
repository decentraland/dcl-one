import { Provider } from 'react-redux';
import { MemoryRouter, Route, Routes } from 'react-router';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Place } from '/@/lib/places';
import { countErrorsSince, fetchLogs } from '/@/lib/sceneInsights';
import { fetchSceneScreens } from '/@/lib/sceneScreens';
import {
  EXPIRED_STREAM_KEY,
  SceneToolError,
  presenters,
  sceneAdmins,
  sceneScreens,
  streamAccess,
} from '/@/lib/sceneTools';
import { fetchFeatureFlags } from '/@/modules/store/featureFlags';
import { fetchPlaces } from '/@/modules/store/places';
import type * as PlacesStore from '/@/modules/store/places';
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
  hasGatekeeper: () => true,
  sceneAdmins: { list: vi.fn(), add: vi.fn(), remove: vi.fn() },
  streamAccess: { get: vi.fn(), create: vi.fn(), renew: vi.fn(), reset: vi.fn(), revoke: vi.fn() },
  sceneScreens: { list: vi.fn(async () => []), put: vi.fn() },
  presenters: { list: vi.fn(), add: vi.fn(), remove: vi.fn() },
}));
vi.mock('/@/lib/sceneInsights', async importOriginal => ({
  ...((await importOriginal()) as object),
  hasInsights: () => true,
  fetchLogs: vi.fn(),
  countErrorsSince: vi.fn(async () => ({ count: 0, capped: false })),
}));
// What a read of the place list the page starts answers: a list, or an error to reject with.
const reread = vi.hoisted(() => ({ answer: new Error('No connected account found') as unknown }));
vi.mock('/@/modules/store/places', async importOriginal => {
  const real = await importOriginal<typeof PlacesStore>();
  const { createAsyncThunk } = await import('@reduxjs/toolkit');
  // The slice's own action type, so its reducers handle this read as the real one.
  const fetchPlaces = createAsyncThunk('places/fetchPlaces', async (_args: unknown) => {
    if (reread.answer instanceof Error) throw reread.answer;
    return reread.answer as Place[];
  });
  return { ...real, actions: { ...real.actions, fetchPlaces } };
});
vi.mock('/@/lib/sceneScreens', async importOriginal => ({
  ...((await importOriginal()) as object),
  fetchSceneScreens: vi.fn(async () => []),
}));

const GATE: Place = {
  key: 'world:plaza.dcl.eth@0,0',
  placeId: 'uuid-gate',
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
  multiplayer: false,
};

const labels = (groups: ReturnType<typeof placeMenu>) =>
  groups.map(group => [group.label, group.items.map(item => item.label)]);

function renderPage(path: string, places: Place[] = [GATE], { flagsLoaded = true } = {}) {
  const store = createTestStore();
  store.dispatch(fetchPlaces.pending('seed'));
  store.dispatch(fetchPlaces.fulfilled(places, 'seed'));
  if (flagsLoaded) {
    store.dispatch(fetchFeatureFlags.fulfilled({ flags: {}, variants: {} } as never, 'flags'));
  }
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
  return store;
}

const ALL_SERVICES = { analytics: false, gatekeeper: true, insights: true };

describe('placeMenu', () => {
  beforeAll(() => setCurrentLocale('en', flatten(en)));

  describe('when the scene runs no Multiplayer Server', () => {
    it('should group the sections and leave the Multiplayer Server group out', () => {
      expect(labels(placeMenu(GATE, ALL_SERVICES))).toEqual([
        ['Performance', ['Overview']],
        ['Moderation', ['Admins', 'Bans']],
        ['Live', ['Streaming and screens']],
      ]);
    });
  });

  describe('when the scene runs a Multiplayer Server and Analytics is on', () => {
    it('should add Analytics and the server logs and storage', () => {
      const groups = labels(
        placeMenu({ ...GATE, multiplayer: true }, { ...ALL_SERVICES, analytics: true }),
      );

      expect(groups[0]).toEqual(['Performance', ['Overview', 'Analytics']]);
      expect(groups[3]).toEqual(['Multiplayer Server', ['Server logs', 'Storage']]);
    });
  });

  describe('when the account may only stream to the scene', () => {
    it('should leave out the Multiplayer Server, which asks for a deployment grant', () => {
      const groups = labels(
        placeMenu({ ...GATE, multiplayer: true, role: 'streamer' }, ALL_SERVICES),
      );

      expect(groups.map(([label]) => label)).toEqual(['Performance', 'Moderation', 'Live']);
    });
  });

  describe('when the account is only an admin of the scene', () => {
    it('should keep Moderation and Live and leave out the Multiplayer Server', () => {
      const groups = labels(placeMenu({ ...GATE, multiplayer: true, role: 'admin' }, ALL_SERVICES));

      expect(groups.map(([label]) => label)).toEqual(['Performance', 'Moderation', 'Live']);
    });
  });

  describe('when the network names no gatekeeper or scene insights service', () => {
    it('should leave out Admins, Bans, Live and Server logs', () => {
      const groups = labels(
        placeMenu(
          { ...GATE, multiplayer: true },
          { analytics: false, gatekeeper: false, insights: false },
        ),
      );

      expect(groups).toEqual([
        ['Performance', ['Overview']],
        ['Multiplayer Server', ['Storage']],
      ]);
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
    reread.answer = new Error('No connected account found');
  });

  describe('when signed out', () => {
    it('should offer to sign in', () => {
      auth.isSignedIn = false;
      renderPage('/places/uuid-gate');

      expect(screen.getByRole('button', { name: 'Sign In' })).toBeTruthy();
    });
  });

  describe('when the place is not one of the wallet', () => {
    it('should read the list once more, then say it was not found and offer the way back', async () => {
      reread.answer = [GATE];
      renderPage('/places/uuid-unknown');

      // A loaded list can predate a publish: the page waits for one more read before deciding.
      expect(screen.queryByRole('heading', { name: 'Place not found' })).toBeNull();
      expect(await screen.findByRole('heading', { name: 'Place not found' })).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Back to Places' })).toBeTruthy();
    });
  });

  describe('when the place was published after the list loaded', () => {
    it('should read the list again and open the place instead of saying it was not found', async () => {
      const fresh: Place = {
        ...GATE,
        key: 'world:fresh.dcl.eth@0,0',
        placeId: 'uuid-fresh',
        name: 'Fresh',
        world: 'fresh.dcl.eth',
      };
      reread.answer = [GATE, fresh];
      renderPage('/places/uuid-fresh');

      expect(screen.queryByRole('heading', { name: 'Place not found' })).toBeNull();
      expect(await screen.findByRole('heading', { level: 1, name: 'Fresh' })).toBeTruthy();
      expect(screen.queryByRole('heading', { name: 'Place not found' })).toBeNull();
    });
  });

  describe('when the place is missing and the list cannot be read again', () => {
    it('should say the places could not be read, not that the place is gone', async () => {
      reread.answer = new Error('places down');
      renderPage('/places/uuid-unknown');

      expect(
        await screen.findByRole('heading', { name: 'Your places could not be loaded' }),
      ).toBeTruthy();
      expect(screen.getByText('places down')).toBeTruthy();
      expect(screen.queryByRole('heading', { name: 'Place not found' })).toBeNull();
    });
  });

  describe('when opened by its key rather than its place id', () => {
    it('should show the place and its overview', () => {
      renderPage(`/places/${encodeURIComponent(GATE.key)}`);

      expect(screen.getByRole('heading', { level: 1, name: 'Gate' })).toBeTruthy();
      expect(screen.getByText('overview section')).toBeTruthy();
    });

    it("should put the place's actions in the header, and offer no way to unpublish it", () => {
      renderPage(`/places/${encodeURIComponent(GATE.key)}`);
      const header = screen.getByRole('banner');

      expect(within(header).getByRole('button', { name: 'Jump In' })).toBeTruthy();
      expect(within(header).getByRole('button', { name: 'Copy URL' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /Unpublish/ })).toBeNull();
      expect(screen.queryByRole('link', { name: 'Settings' })).toBeNull();
    });
  });

  describe('when the scene has a thumbnail', () => {
    it('should show it in the header, and leave it out when it fails to load', () => {
      renderPage('/places/uuid-gate', [{ ...GATE, thumbnail: 'https://example.com/gate.png' }]);
      const picture = within(screen.getByRole('banner')).getByTestId('place-thumbnail');
      expect(picture.getAttribute('src')).toBe('https://example.com/gate.png');

      fireEvent.error(picture);

      expect(screen.queryByTestId('place-thumbnail')).toBeNull();
    });
  });

  describe('when the scene has no thumbnail', () => {
    it('should show no picture in the header', () => {
      renderPage('/places/uuid-gate');

      expect(screen.queryByTestId('place-thumbnail')).toBeNull();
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

  describe('when an Analytics link opens before the feature flags load', () => {
    it('should wait for them instead of sending it to the overview', () => {
      renderPage('/places/uuid-gate/analytics', [GATE], { flagsLoaded: false });

      expect(screen.queryByText('overview section')).toBeNull();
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

  describe('when the place is in a World', () => {
    it("should link to the World's page, where its settings and roles are", () => {
      renderPage('/places/uuid-gate');

      expect(screen.getByRole('link', { name: 'Open World page' }).getAttribute('href')).toBe(
        '/places/world/plaza.dcl.eth',
      );
    });
  });

  describe('when the account is only an admin of a World scene', () => {
    it('should offer no World page and no way to unpublish it', () => {
      renderPage('/places/uuid-gate', [{ ...GATE, role: 'admin' }]);

      expect(screen.queryByRole('link', { name: 'Open World page' })).toBeNull();
      expect(screen.queryByRole('button', { name: /Unpublish/ })).toBeNull();
      expect(
        within(screen.getByRole('banner')).getByRole('button', { name: 'Jump In' }),
      ).toBeTruthy();
    });
  });

  describe('when the scene has no stream key', () => {
    it('should say presenters need one, and read them again once it is created', async () => {
      vi.mocked(streamAccess.get).mockResolvedValue(null);
      vi.mocked(streamAccess.create).mockResolvedValue({} as never);
      vi.mocked(presenters.list).mockResolvedValueOnce(null).mockResolvedValue([]);
      renderPage('/places/uuid-gate/live');

      expect(await screen.findByText(/Create a stream key above first/)).toBeTruthy();
      fireEvent.click(await screen.findByRole('button', { name: 'Create a stream key' }));

      await waitFor(() => expect(presenters.list).toHaveBeenCalledTimes(2));
      expect(await screen.findByText('No presenters.')).toBeTruthy();
    });
  });

  describe('when the stream key has expired', () => {
    it('should say so and renew it', async () => {
      vi.mocked(streamAccess.get).mockResolvedValue(EXPIRED_STREAM_KEY);
      vi.mocked(streamAccess.renew).mockResolvedValue({} as never);
      vi.mocked(presenters.list).mockResolvedValue(null);
      renderPage('/places/uuid-gate/live');

      expect(await screen.findByText(/This stream key has expired/)).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Renew key' }));

      await waitFor(() => expect(streamAccess.renew).toHaveBeenCalledTimes(1));
      expect(streamAccess.create).not.toHaveBeenCalled();
    });
  });

  describe("when the scene's screens have nothing stored yet", () => {
    it('should list every screen of the published scene, ready to set', async () => {
      vi.mocked(streamAccess.get).mockResolvedValue(null);
      vi.mocked(presenters.list).mockResolvedValue(null);
      vi.mocked(sceneScreens.list).mockResolvedValue([
        { entity: 521, src: 'https://video.example/b.m3u8' },
      ]);
      vi.mocked(fetchSceneScreens).mockResolvedValue([
        { entity: 520, name: 'Main stage' },
        { entity: 521, name: '' },
      ]);
      renderPage('/places/uuid-gate/live');

      const stage = (await screen.findByRole('textbox', {
        name: 'Video URL of Main stage',
      })) as HTMLInputElement;
      expect(stage.value).toBe('');
      expect(
        (screen.getByRole('textbox', { name: 'Video URL of screen 521' }) as HTMLInputElement)
          .value,
      ).toBe('https://video.example/b.m3u8');

      fireEvent.change(stage, { target: { value: 'https://video.example/a.m3u8' } });
      fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);

      await waitFor(() =>
        expect(sceneScreens.put).toHaveBeenCalledWith(
          expect.anything(),
          { entity: 520, src: 'https://video.example/a.m3u8', playing: true },
          expect.anything(),
        ),
      );
    });
  });

  describe('when the server logs open', () => {
    it("should show the server's count of today's errors", async () => {
      vi.mocked(fetchLogs).mockResolvedValue({ logs: [], nextCursor: null });
      vi.mocked(countErrorsSince).mockResolvedValue({ count: 10_000, capped: true });
      renderPage('/places/uuid-gate/logs', [{ ...GATE, multiplayer: true }]);

      expect(await screen.findByText('10,000+')).toBeTruthy();
      const since = vi.mocked(countErrorsSince).mock.calls[0][1];
      expect([since.getHours(), since.getMinutes(), since.toDateString()]).toEqual([
        0,
        0,
        new Date().toDateString(),
      ]);
    });
  });

  describe('when older server log lines fail to load', () => {
    it('should keep the lines already shown and say what failed', async () => {
      vi.mocked(fetchLogs)
        .mockResolvedValueOnce({
          logs: [
            {
              id: 'a',
              timestamp: '2026-12-21T08:59:58Z',
              level: 'info',
              source: 'scene',
              message: 'round 14 started',
              truncated: false,
            },
          ],
          nextCursor: 'older',
        } as never)
        .mockRejectedValueOnce(new Error('insights down'));
      renderPage('/places/uuid-gate/logs', [{ ...GATE, multiplayer: true }]);

      fireEvent.click(await screen.findByRole('button', { name: 'Show older lines' }));

      expect(
        await screen.findByText('Older lines could not be loaded: insights down'),
      ).toBeTruthy();
      expect(screen.getByText('round 14 started')).toBeTruthy();
    });
  });
});
