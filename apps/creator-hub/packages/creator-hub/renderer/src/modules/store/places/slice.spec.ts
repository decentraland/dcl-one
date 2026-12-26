import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { settings as settingsPreload } from '#preload';

import { watchlistFor, withWatchlist } from '../../../../../shared/types/analytics-watchlist';
import { AuthServerProvider } from '../../../lib/auth';
import { fetchMetrics, type LocationMetrics } from '../../../lib/metricsApi';
import type { Place } from '../../../lib/places';
import { WorldRoleType, type WorldScene } from '../../../lib/worlds';
import { hasGatekeeper, ownAdminGrants } from '../../../lib/sceneTools';
import type * as SceneTools from '../../../lib/sceneTools';
import { createTestStore } from '../../../../tests/utils/testStore';
import type * as ManagementUtils from '../management/utils';
import { fetchDeployedWorlds, fetchWorldSceneList } from '../management/utils';
import { fetchContributableNames } from '../ens';
import { accountChanged } from '../account';
import { actions, selectors, visibleRows, type PlaceRow } from './slice';

const WALLET = '0x00000000000000000000000000000000000000aa';

vi.mock('../../../lib/auth', () => ({ AuthServerProvider: { getAccount: vi.fn() } }));
vi.mock('../../../lib/metricsApi', () => ({ fetchMetrics: vi.fn() }));
vi.mock('/@/config', () => ({
  config: { get: (key: string) => (key === 'PLACES_API_URL' ? 'https://places.example' : '') },
}));
vi.mock('/@/lib/sceneTools', async importOriginal => ({
  ...(await importOriginal<typeof SceneTools>()),
  hasGatekeeper: vi.fn(() => false),
  ownAdminGrants: vi.fn(),
}));
vi.mock('../management/utils', async importOriginal => ({
  ...(await importOriginal<typeof ManagementUtils>()),
  fetchDeployedWorlds: vi.fn(),
  fetchWorldSceneList: vi.fn(),
}));
vi.mock('/@/modules/store/ens', async () => {
  const actual = await import('../ens');
  const answer = <T>(read: () => Promise<T>) => {
    const value = read();
    return Object.assign(value, { unwrap: () => value });
  };
  return {
    ...actual,
    fetchContributableNames: vi.fn(() => () => answer(async () => ({ names: [], streamOnly: [] }))),
    fetchENSList: vi.fn(() => () => answer(async () => [])),
  };
});
vi.mock('/@/modules/store/land', async () => {
  const actual = await import('../land');
  const asDispatchedThunk = <T>(value: T) =>
    Object.assign(Promise.resolve(value), { unwrap: () => Promise.resolve(value) });
  return {
    ...actual,
    fetchLandList: vi.fn(() => () => asDispatchedThunk({ land: [] as unknown[] })),
  };
});

const scene = (entityId: string, base: string, title: string, extra = {}): WorldScene =>
  ({
    entityId,
    parcels: [base],
    createdAt: '2026-12-01T00:00:00.000Z',
    deployer: WALLET,
    entity: {
      content: [],
      metadata: { display: { title }, scene: { base, parcels: [base] }, ...extra },
    },
  }) as unknown as WorldScene;

const worlds = [
  {
    project: { id: 'plaza.dcl.eth', owner: WALLET, role: WorldRoleType.OWNER },
    scenes: [
      scene('bafkreib', '10,0', 'Market'),
      scene('bafkreia', '0,0', 'Gate', { authoritativeMultiplayer: true }),
    ],
  },
] as unknown as Awaited<ReturnType<typeof fetchDeployedWorlds>>;

const weekly = (lastWeek: number, before: number): LocationMetrics =>
  ({
    location_key: 'unused',
    x: 0,
    y: 0,
    builder_project_id: null,
    metrics: {
      unique_visitors_weekly: [
        { series: 'all', period: '2026-11-30', value: before },
        { series: 'all', period: '2026-12-07', value: lastWeek },
      ],
    },
  }) as LocationMetrics;

describe('places slice', () => {
  let store: ReturnType<typeof createTestStore>;
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(AuthServerProvider.getAccount).mockReturnValue(WALLET);
    vi.mocked(fetchDeployedWorlds).mockResolvedValue(worlds);
    vi.mocked(fetchMetrics).mockResolvedValue({
      exported_at: '2026-12-15T00:00:00.000Z',
      locations: [weekly(120, 100), weekly(5, 10)],
    } as never);
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          data: [
            {
              id: 'uuid-gate',
              world: true,
              world_name: 'plaza.dcl.eth',
              base_position: '0,0',
              user_count: 7,
            },
          ],
        }),
      ),
    );
    store = createTestStore();
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  describe('when the places load', () => {
    beforeEach(async () => {
      await store.dispatch(actions.fetchPlaces());
      await vi.waitFor(() => {
        const { metrics, catalogue } = store.getState().places;
        expect([metrics.status, catalogue.status]).toEqual(['succeeded', 'succeeded']);
      });
    });

    it('should list one place per world scene, ordered by base parcel', () => {
      const places = store.getState().places.places;
      expect(places.map(p => p.name)).toEqual(['Gate', 'Market']);
    });

    it('should know which scene runs a Multiplayer Server', () => {
      expect(store.getState().places.places.map(p => p.multiplayer)).toEqual([true, false]);
    });

    it("should attach the catalogue's place id and live count to the matching scene", () => {
      const [gate, market] = store.getState().places.places;
      expect(gate.placeId).toBe('uuid-gate');
      expect(market.placeId).toBeNull();
      expect(store.getState().places.liveByKey).toEqual({ 'world:plaza.dcl.eth@0,0': 7 });
    });

    it('should ask the catalogue for the world by name', () => {
      expect(String(fetchSpy.mock.calls[0][0])).toBe(
        'https://places.example/places?names=plaza.dcl.eth&limit=100',
      );
    });

    it("should attach last week's visitors and the change from the week before", () => {
      const rows = selectors.getRows(store.getState());
      expect(rows.map(row => [row.visitors, row.trend])).toEqual([
        [120, 20],
        [5, -50],
      ]);
      expect(rows.map(row => row.week)).toEqual([
        Date.parse('2026-12-07T00:00:00Z'),
        Date.parse('2026-12-07T00:00:00Z'),
      ]);
    });

    it('should find a place by its place id or by its key', () => {
      const state = store.getState();
      expect(selectors.getPlace(state, 'uuid-gate')?.name).toBe('Gate');
      expect(selectors.getPlace(state, 'world:plaza.dcl.eth@10,0')?.name).toBe('Market');
    });
  });

  describe('when no account is signed in', () => {
    beforeEach(() => {
      vi.mocked(AuthServerProvider.getAccount).mockReturnValue(undefined as never);
    });

    it('should fail without asking for anything', async () => {
      await store.dispatch(actions.fetchPlaces());
      expect(store.getState().places.status).toBe('failed');
      expect(fetchDeployedWorlds).not.toHaveBeenCalled();
    });
  });

  describe('when the account changes while the places load', () => {
    it("should drop the previous account's late answer and attach nothing to it", async () => {
      let answer: (value: typeof worlds) => void = () => {};
      vi.mocked(fetchDeployedWorlds).mockReturnValue(new Promise(resolve => (answer = resolve)));
      const pending = store.dispatch(actions.fetchPlaces());
      await vi.waitFor(() => expect(fetchDeployedWorlds).toHaveBeenCalled());

      store.dispatch(accountChanged());
      answer(worlds);
      await pending;

      expect(store.getState().places.places).toEqual([]);
      expect(fetchMetrics).not.toHaveBeenCalled();
    });
  });

  describe('when the places are read again', () => {
    beforeEach(async () => {
      await store.dispatch(actions.fetchPlaces());
    });

    it('should keep showing the list while the read runs', async () => {
      let answer: (value: typeof worlds) => void = () => {};
      vi.mocked(fetchDeployedWorlds).mockReturnValue(new Promise(resolve => (answer = resolve)));
      const again = store.dispatch(actions.fetchPlaces());

      expect(store.getState().places.status).toBe('succeeded');
      expect(store.getState().places.places).toHaveLength(2);
      answer(worlds);
      await again;
    });

    it('should keep the list when the read fails', async () => {
      vi.mocked(fetchDeployedWorlds).mockRejectedValue(new Error('worlds down'));
      await store.dispatch(actions.fetchPlaces());

      expect(store.getState().places.status).toBe('succeeded');
      expect(store.getState().places.places).toHaveLength(2);
    });

    it('should read once for callers that ask together, and answer each of them', async () => {
      vi.mocked(fetchDeployedWorlds).mockClear();
      const answers = await Promise.all([
        store.dispatch(actions.fetchPlaces({ fresh: true })).unwrap(),
        store.dispatch(actions.fetchPlaces({ fresh: true })).unwrap(),
      ]);

      expect(fetchDeployedWorlds).toHaveBeenCalledTimes(1);
      expect(answers.map(places => places.length)).toEqual([2, 2]);
    });

    it('should not join a read that started before the change it follows', async () => {
      let answer: (value: typeof worlds) => void = () => {};
      vi.mocked(fetchDeployedWorlds)
        .mockClear()
        .mockReturnValueOnce(new Promise(resolve => (answer = resolve)));
      const earlier = store.dispatch(actions.fetchPlaces({ fresh: true }));
      await new Promise(resolve => setTimeout(resolve, 0));

      await store.dispatch(actions.fetchPlaces({ fresh: true }));

      expect(fetchDeployedWorlds).toHaveBeenCalledTimes(2);
      answer(worlds);
      await earlier;
    });
  });

  describe('when the wallet may only stream to a World', () => {
    it("should list that World's scenes with the streamer role", async () => {
      vi.mocked(fetchContributableNames).mockImplementation((() => () => {
        const value = Promise.resolve({ names: [], streamOnly: ['stage.dcl.eth'] });
        return Object.assign(value, { unwrap: () => value });
      }) as never);
      vi.mocked(fetchWorldSceneList).mockResolvedValue([scene('bafkreis', '0,0', 'Stage')]);

      await store.dispatch(actions.fetchPlaces({ fresh: true }));

      const stage = store.getState().places.places.find(place => place.world === 'stage.dcl.eth');
      expect(stage?.role).toBe('streamer');
      expect(store.getState().places.streamOnlyListed).toBe(true);
    });

    it('should keep the rest of the list and say so when those Worlds cannot be read', async () => {
      vi.mocked(fetchContributableNames).mockImplementation((() => () => {
        const value = Promise.reject(new Error('names down'));
        value.catch(() => {});
        return Object.assign(value, { unwrap: () => value });
      }) as never);

      await store.dispatch(actions.fetchPlaces({ fresh: true }));

      expect(store.getState().places.places).toHaveLength(2);
      expect(store.getState().places.streamOnlyListed).toBe(false);
    });

    it('should ask for the NAME permissions strictly, so a failed read is not taken for none', async () => {
      await store.dispatch(actions.fetchPlaces({ fresh: true }));

      expect(fetchContributableNames).toHaveBeenCalledWith(
        expect.objectContaining({ strict: true }),
      );
    });
  });

  describe('when the network has no gatekeeper', () => {
    it('should not ask for admin grants', async () => {
      await store.dispatch(actions.fetchPlaces({ fresh: true }));

      expect(ownAdminGrants).not.toHaveBeenCalled();
      expect(store.getState().places.adminsListed).toBe(true);
    });
  });

  describe('when the wallet is an admin of scenes', () => {
    const land = {
      id: 'bafkreiland',
      pointers: ['20,30', '21,30'],
      timestamp: 1_700_000_000_000,
      content: [],
      metadata: { display: { title: 'Fair' }, scene: { base: '20,30', parcels: ['20,30'] } },
    };

    beforeEach(() => {
      vi.mocked(hasGatekeeper).mockReturnValue(true);
      vi.mocked(fetchWorldSceneList).mockResolvedValue([scene('bafkreis', '0,0', 'Stage')]);
      fetchSpy.mockImplementation(async (url: string | URL | Request) =>
        String(url).includes('/content/entities/active')
          ? new Response(JSON.stringify([land]))
          : new Response(JSON.stringify({ data: [] })),
      );
    });

    it('should list them with the admin role, once each', async () => {
      vi.mocked(ownAdminGrants).mockResolvedValue([
        {
          place_id: 'id-stage',
          added_by: '0xb',
          created_at: 2,
          world: 'stage.dcl.eth',
          entity_id: 'bafkreis',
        },
        {
          place_id: 'id-gate',
          added_by: '0xb',
          created_at: 1,
          world: 'plaza.dcl.eth',
          entity_id: 'bafkreia',
        },
        { place_id: '20,30', added_by: '0xb', created_at: 3 },
        { place_id: '21,30', added_by: '0xb', created_at: 4 },
      ]);
      vi.mocked(fetchWorldSceneList).mockImplementation(async (_api, name) =>
        name === 'plaza.dcl.eth'
          ? [scene('bafkreia', '0,0', 'Gate')]
          : [scene('bafkreis', '0,0', 'Stage')],
      );

      await store.dispatch(actions.fetchPlaces({ fresh: true }));

      const { places, adminsListed } = store.getState().places;
      expect(adminsListed).toBe(true);
      expect(places.map(place => [place.key, place.role])).toEqual([
        ['world:plaza.dcl.eth@0,0', 'owner'],
        ['world:plaza.dcl.eth@10,0', 'owner'],
        ['world:stage.dcl.eth@0,0', 'admin'],
        ['land:20,30', 'admin'],
      ]);
      expect(places.find(place => place.key === 'land:20,30')).toMatchObject({
        name: 'Fair',
        landId: null,
        entityId: 'bafkreiland',
      });
    });

    it('should keep the rest of the list and say so when the grants cannot be read', async () => {
      vi.mocked(ownAdminGrants).mockRejectedValue(new Error('gatekeeper down'));

      await store.dispatch(actions.fetchPlaces({ fresh: true }));

      expect(store.getState().places.places).toHaveLength(2);
      expect(store.getState().places.adminsListed).toBe(false);
    });

    it("should say so when an admin place's World cannot be read", async () => {
      vi.mocked(ownAdminGrants).mockResolvedValue([
        {
          place_id: 'id-stage',
          added_by: '0xb',
          created_at: 2,
          world: 'stage.dcl.eth',
          entity_id: 'bafkreis',
        },
      ]);
      vi.mocked(fetchWorldSceneList).mockResolvedValue(null);

      await store.dispatch(actions.fetchPlaces({ fresh: true }));

      expect(store.getState().places.places).toHaveLength(2);
      expect(store.getState().places.adminsListed).toBe(false);
    });
  });

  describe('when the account changes while the analytics load', () => {
    it("should keep the previous account's late answer out", async () => {
      let answer: (value: unknown) => void = () => {};
      vi.mocked(fetchMetrics).mockReturnValue(new Promise(resolve => (answer = resolve)) as never);
      const places = store.getState().places.places;
      const pending = store.dispatch(actions.fetchPlaceMetrics(places));

      store.dispatch(accountChanged());
      answer({ exported_at: '2026-12-15T00:00:00.000Z', locations: [] });
      await pending;

      expect(store.getState().places.metrics.status).toBe('idle');
      expect(store.getState().places.exportedAt).toBe('');
    });
  });
});

const row = (name: string, overrides: Partial<PlaceRow> = {}, place: Partial<Place> = {}) =>
  ({
    place: { key: name, name, kind: 'world', world: `${name}.dcl.eth`, ...place } as Place,
    visitors: null,
    trend: null,
    week: null,
    live: null,
    pinned: false,
    ...overrides,
  }) as PlaceRow;

describe('visibleRows', () => {
  const rows = [
    row('alpha', { visitors: 10 }),
    row('bravo', { visitors: 50 }, { kind: 'land', world: null }),
    row('charlie', { visitors: 5 }),
    row('delta', { pinned: true }),
  ];
  const names = (list: PlaceRow[]) => list.map(r => r.place.name);

  describe('when sorting by visitors', () => {
    it('should list pinned places first, then the most visited', () => {
      expect(names(visibleRows(rows, 'all', '', 'visitors'))).toEqual([
        'delta',
        'bravo',
        'alpha',
        'charlie',
      ]);
    });
  });

  describe('when sorting by name', () => {
    it('should ignore visitors', () => {
      expect(names(visibleRows(rows, 'all', '', 'name'))).toEqual([
        'delta',
        'alpha',
        'bravo',
        'charlie',
      ]);
    });
  });

  describe('when filtering', () => {
    it.each([
      ['worlds', ['delta', 'alpha', 'charlie']],
      ['genesis', ['bravo']],
      ['pinned', ['delta']],
    ] as const)('should keep only the %s places', (filter, expected) => {
      expect(names(visibleRows(rows, filter, '', 'visitors'))).toEqual(expected);
    });
  });

  describe('when searching', () => {
    it('should match the name or the world', () => {
      expect(names(visibleRows(rows, 'all', 'CHAR', 'name'))).toEqual(['charlie']);
      expect(names(visibleRows(rows, 'all', 'alpha.dcl', 'name'))).toEqual(['alpha']);
    });
  });
});

describe('pinned places', () => {
  let stored: unknown;
  let store: ReturnType<typeof createTestStore>;

  beforeEach(() => {
    vi.clearAllMocks();
    stored = undefined;
    vi.mocked(AuthServerProvider.getAccount).mockReturnValue(WALLET);
    vi.mocked(settingsPreload.getAnalyticsWatchlist).mockImplementation(async address =>
      watchlistFor(stored, address),
    );
    vi.mocked(settingsPreload.setAnalyticsWatchlist).mockImplementation(
      async (address, placeIds) => {
        stored = withWatchlist(stored, address, placeIds);
      },
    );
    store = createTestStore();
  });

  describe('when a place is pinned after the stored list loaded', () => {
    beforeEach(async () => {
      await store.dispatch(actions.loadPinnedPlaces({ address: WALLET }));
      await store.dispatch(actions.togglePin('world:plaza.dcl.eth@0,0'));
    });

    it('should pin it and save the list for the wallet', () => {
      expect(store.getState().places.pinnedPlaceIds).toEqual(['world:plaza.dcl.eth@0,0']);
      expect(settingsPreload.setAnalyticsWatchlist).toHaveBeenCalledWith(WALLET, [
        'world:plaza.dcl.eth@0,0',
      ]);
    });

    it('should unpin it when toggled again', async () => {
      await store.dispatch(actions.togglePin('world:plaza.dcl.eth@0,0'));
      expect(store.getState().places.pinnedPlaceIds).toEqual([]);
    });
  });

  describe('when a place is pinned before the stored list loaded', () => {
    it('should not save over the stored list', async () => {
      await store.dispatch(actions.togglePin('land:1,1'));
      expect(settingsPreload.setAnalyticsWatchlist).not.toHaveBeenCalled();
    });
  });

  describe('when a place is pinned while the stored list loads', () => {
    it('should keep the pin, added to the stored list', async () => {
      stored = withWatchlist(undefined, WALLET, ['land:1,1']);
      const loading = store.dispatch(actions.loadPinnedPlaces({ address: WALLET }));
      await store.dispatch(actions.togglePin('world:plaza.dcl.eth@0,0'));
      await loading;

      expect(store.getState().places.pinnedPlaceIds).toEqual([
        'land:1,1',
        'world:plaza.dcl.eth@0,0',
      ]);
      expect(watchlistFor(stored, WALLET)).toEqual(['land:1,1', 'world:plaza.dcl.eth@0,0']);
    });
  });
});
