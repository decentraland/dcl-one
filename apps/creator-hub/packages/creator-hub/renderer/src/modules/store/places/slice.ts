import { createSelector, createSlice, type PayloadAction } from '@reduxjs/toolkit';
import { settings as settingsPreload } from '#preload';

import type { Async, Status } from '/shared/types/async';
import { MetricsWindow } from '/shared/types/place-analytics';

import { config } from '/@/config';
import { AuthServerProvider } from '/@/lib/auth';
import { type Land, Lands, ownedCoords, parseCoords } from '/@/lib/land';
import { fetchMetrics, type LocationMetrics } from '/@/lib/metricsApi';
import {
  type CataloguePlace,
  type EmptyHolding,
  type Place,
  adminPlaces,
  emptyHoldings,
  landPlaces,
  liveCounts,
  placeLocation,
  withPlaceIds,
  worldPlaces,
} from '/@/lib/places';
import { toWeeklyVisitors, weeklyTrend } from '/@/lib/placeAnalytics.adapter';
import { type AdminGrant, hasGatekeeper, ownAdminGrants } from '/@/lib/sceneTools';
import { WorldRoleType, Worlds } from '/@/lib/worlds';
import type { AppState } from '/@/modules/store';
import { accountChanged, isSignedInAccount } from '/@/modules/store/account';
import {
  type ContributableNames,
  fetchContributableNames,
  fetchENSList,
} from '/@/modules/store/ens';
import { fetchLandList } from '/@/modules/store/land';
import {
  fetchDeployedWorlds,
  fetchWorldSceneList,
  groupLandDeployments,
} from '/@/modules/store/management/utils';
import { createAsyncThunk } from '/@/modules/store/thunk';

/**
 * The Places store: every scene the signed-in wallet owns, manages or helps publish, read once.
 * Analytics and the live counts attach to it by place key; the Places list,
 * the World and LAND pages and the Place page all read from here.
 */

export type PlaceFilter = 'all' | 'worlds' | 'genesis' | 'pinned';
export type PlaceSort = 'visitors' | 'name';

/** One attached read; `requestId` keeps an answer for a previous account out. */
type Part = { status: Status; error: string | null; requestId: string | null };
const idle = (): Part => ({ status: 'idle', error: null, requestId: null });

export type PlacesState = {
  places: Place[];
  /** The analytics export, keyed by place key. */
  metricsByKey: Record<string, LocationMetrics>;
  /** The warehouse's export stamp, shown as an "as of" date. */
  exportedAt: string;
  metrics: Part;
  /** People in each place now, by place key, from the places catalogue. */
  liveByKey: Record<string, number>;
  catalogue: Part;
  /** The Worlds and LAND the wallet holds with nothing published on them. */
  emptyHoldings: EmptyHolding[];
  holdings: Part;
  /** Whether a read of the empty holdings has ended for this account; reading them again keeps it. */
  holdingsSettled: boolean;
  /**
   * Whether the last read listed the Worlds the wallet may only stream to. When it could not,
   * `places` lacks their scenes and the page offers to read again.
   */
  streamOnlyListed: boolean;
  /**
   * Whether the last read listed the scenes the wallet is only an admin of. When it could not,
   * `places` lacks them and the page offers to read again. A network with no gatekeeper has none.
   */
  adminsListed: boolean;
  window: MetricsWindow;
  filter: PlaceFilter;
  sortBy: PlaceSort;
  searchQuery: string;
  /** Saved per wallet in the app settings, by place key; may name places no longer listed. */
  pinnedPlaceIds: string[];
  watchlist: { address: string | null; status: Status; requestId: string | null };
  requestId: string | null;
};

export const initialState: Async<PlacesState> = {
  places: [],
  metricsByKey: {},
  exportedAt: '',
  metrics: idle(),
  liveByKey: {},
  catalogue: idle(),
  emptyHoldings: [],
  holdings: idle(),
  holdingsSettled: false,
  streamOnlyListed: true,
  adminsListed: true,
  window: MetricsWindow.LAST_30_DAYS,
  filter: 'all',
  sortBy: 'visitors',
  searchQuery: '',
  pinnedPlaceIds: [],
  watchlist: { address: null, status: 'idle', requestId: null },
  requestId: null,
  status: 'idle',
  error: null,
};

/** The scenes of the Worlds the wallet may only stream to, or null when one could not be read. */
async function streamOnlyWorlds(worldsApi: Worlds, names: string[]) {
  const listed = await Promise.all(
    names.map(async name => ({ name, scenes: await fetchWorldSceneList(worldsApi, name) })),
  );
  if (listed.some(({ scenes }) => scenes === null)) return null;
  return listed.map(({ name, scenes }) => ({
    name,
    owner: undefined,
    role: WorldRoleType.COLLABORATOR,
    streamOnly: true,
    scenes: scenes ?? [],
  }));
}

/**
 * The scenes the wallet is only an admin of, from the gatekeeper's list of its grants, or null when
 * a read failed. Each world grant's world is listed, and the active scenes at the Genesis grants'
 * base parcels are read, to name the scene and show it as the other places are shown.
 */
async function adminOnlyPlaces(
  grants: AdminGrant[],
  places: Place[],
  worldsApi: Worlds,
  landsApi: Lands,
): Promise<Place[] | null> {
  const worldNames = [...new Set(grants.flatMap(grant => (grant.world ? [grant.world] : [])))];
  const coords = grants.flatMap(grant => {
    const base = grant.world ? null : parseCoords(grant.place_id);
    return base ? [[base.x, base.y] as [number, number]] : [];
  });
  const [worlds, landScenes] = await Promise.all([
    Promise.all(worldNames.map(name => fetchWorldSceneList(worldsApi, name))),
    coords.length ? landsApi.fetchLandPublishedScenes(coords).catch(() => null) : [],
  ]);
  if (landScenes === null || worlds.some(scenes => scenes === null)) return null;
  const worldScenes = Object.fromEntries(worldNames.map((name, i) => [name, worlds[i] ?? []]));
  return adminPlaces(grants, worldScenes, landScenes, places, {
    world: hash => worldsApi.getContentSrcUrl(hash),
    land: hash => landsApi.getContentSrcUrl(hash),
  });
}

/**
 * The wallet's world scenes and Genesis City scenes, one place each, with the scenes of the
 * Worlds it may only stream to. Those come from the NAME permissions read, which the empty
 * Worlds reuse; when it fails the list goes without them and says so.
 */
async function collectPlaces(
  address: string,
  lands: Land[],
  readNames: () => Promise<ContributableNames>,
) {
  const worldsApi = new Worlds();
  const landsApi = new Lands();
  const [worlds, landScenes, contributable, grants] = await Promise.all([
    fetchDeployedWorlds(worldsApi, address),
    ownedCoords(lands).length ? landsApi.fetchLandPublishedScenes(ownedCoords(lands)) : [],
    readNames().catch(() => null),
    hasGatekeeper() ? ownAdminGrants().catch(() => null) : Promise.resolve([]),
  ]);
  const streamOnly = contributable
    ? await streamOnlyWorlds(worldsApi, contributable.streamOnly)
    : null;
  const places = [
    ...worldPlaces(
      [
        ...worlds.map(({ project, scenes }) => ({
          name: project.id,
          owner: project.owner,
          role: project.role,
          scenes,
        })),
        ...(streamOnly ?? []),
      ],
      hash => worldsApi.getContentSrcUrl(hash),
    ),
    ...landPlaces(lands, groupLandDeployments(lands, landScenes), hash =>
      landsApi.getContentSrcUrl(hash),
    ),
  ];
  const admins = grants ? await adminOnlyPlaces(grants, places, worldsApi, landsApi) : null;
  return {
    places: [...places, ...(admins ?? [])],
    contributable,
    streamOnlyListed: streamOnly !== null,
    adminsListed: admins !== null,
  };
}

type PlacesRead = Awaited<ReturnType<typeof collectPlaces>> & { lands: Land[] };

/**
 * The read of the place list under way, which callers that ask meanwhile share. A fresh read can be
 * joined only by fresh requests made in the same turn it started in (callers that ask together):
 * one made later follows a change that read may predate.
 */
let reading: {
  address: string;
  fresh: boolean;
  joinable: boolean;
  read: Promise<PlacesRead>;
} | null = null;

/**
 * Loads the place list, then attaches analytics and the catalogue to it. Asked
 * while a read for the same account runs, it shares that read's answer. `fresh`, asked after a
 * change (an unpublish, a stale-scene answer), joins only a fresh read started in the same turn,
 * and reads the LAND list again instead of the one from sign-in.
 */
export const fetchPlaces = createAsyncThunk(
  'places/fetchPlaces',
  async (args: { fresh?: boolean } | void, { dispatch, getState, requestId }): Promise<Place[]> => {
    const address = AuthServerProvider.getAccount();
    if (!address) throw new Error('No connected account found');
    const fresh = !!args?.fresh;
    if (reading?.address !== address || (fresh && !(reading.fresh && reading.joinable))) {
      const read = (async (): Promise<PlacesRead> => {
        const land = getState().land;
        const lands =
          !args?.fresh && land.status === 'succeeded'
            ? land.data
            : (await dispatch(fetchLandList({ address })).unwrap()).land;
        const readNames = () =>
          dispatch(fetchContributableNames({ address, strict: true })).unwrap();
        return { ...(await collectPlaces(address, lands, readNames)), lands };
      })();
      const current = { address, fresh, joinable: true, read };
      reading = current;
      setTimeout(() => (current.joinable = false), 0);
      const done = () => {
        if (reading?.read === read) reading = null;
      };
      read.then(done, done);
    }
    const { places, lands, contributable, streamOnlyListed, adminsListed } = await reading.read;
    // Only the latest request of the signed-in account attaches anything.
    if (getState().places.requestId !== requestId) return places;
    dispatch(slice.actions.streamOnlyRead(streamOnlyListed));
    dispatch(slice.actions.adminsRead(adminsListed));
    void dispatch(fetchPlaceMetrics(places));
    void dispatch(fetchCatalogue(places));
    void dispatch(
      fetchEmptyHoldings({ address, places, lands, contributable: contributable ?? undefined }),
    );
    return places;
  },
);

/** One batched request answers the list and every Analytics tab. */
export const fetchPlaceMetrics = createAsyncThunk(
  'places/fetchPlaceMetrics',
  async (places: Place[]) => {
    if (places.length === 0) return { exportedAt: '', metricsByKey: {} };
    const batch = await fetchMetrics(places.map(placeLocation));
    return {
      exportedAt: batch.exported_at,
      metricsByKey: Object.fromEntries(
        places.map((place, index) => [place.key, batch.locations[index]]),
      ),
    };
  },
);

const CATALOGUE_PAGE = 100;

async function catalogueRows(query: URLSearchParams): Promise<CataloguePlace[]> {
  const base = config.get('PLACES_API_URL');
  if (!base) return [];
  query.set('limit', String(CATALOGUE_PAGE));
  const response = await fetch(`${base}/places?${query.toString()}`);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`The places catalogue answered ${response.status}`);
  }
  const body = await response.json();
  return Array.isArray(body?.data) ? body.data : [];
}

/**
 * The Worlds and LAND with nothing published on them. A World is empty when no place is in it,
 * since the place list holds every scene of every World the wallet may deploy to.
 */
export const fetchEmptyHoldings = createAsyncThunk(
  'places/fetchEmptyHoldings',
  async (
    {
      address,
      places,
      lands,
      contributable,
    }: { address: string; places: Place[]; lands: Land[]; contributable?: ContributableNames },
    { dispatch },
  ) => {
    const names = await dispatch(fetchENSList({ address, contributable })).unwrap();
    return emptyHoldings(names, lands, places, address);
  },
);

/**
 * Place ids and live counts from the places catalogue: Genesis City scenes by base parcel, world
 * scenes by world name. A place the catalogue does not list keeps its key as its route.
 */
export const fetchCatalogue = createAsyncThunk('places/fetchCatalogue', async (places: Place[]) => {
  const positions = [...new Set(places.filter(p => !p.world).map(p => `${p.base.x},${p.base.y}`))];
  const worlds = [...new Set(places.flatMap(p => (p.world ? [p.world] : [])))];
  const requests: Promise<CataloguePlace[]>[] = [];
  for (let i = 0; i < positions.length; i += CATALOGUE_PAGE) {
    const query = new URLSearchParams();
    positions.slice(i, i + CATALOGUE_PAGE).forEach(p => query.append('positions', p));
    requests.push(catalogueRows(query));
  }
  for (let i = 0; i < worlds.length; i += 20) {
    const query = new URLSearchParams();
    worlds.slice(i, i + 20).forEach(name => query.append('names', name));
    requests.push(catalogueRows(query));
  }
  return (await Promise.all(requests)).flat();
});

export const loadPinnedPlaces = createAsyncThunk(
  'places/loadPinnedPlaces',
  async ({ address }: { address: string }) => settingsPreload.getAnalyticsWatchlist(address),
  { condition: isSignedInAccount },
);

export const savePinnedPlaces = createAsyncThunk(
  'places/savePinnedPlaces',
  async ({ address, placeIds }: { address: string; placeIds: string[] }) =>
    settingsPreload.setAnalyticsWatchlist(address, placeIds),
  { condition: isSignedInAccount },
);

const slice = createSlice({
  name: 'places',
  initialState,
  reducers: {
    adminsRead: (state, action: PayloadAction<boolean>) => {
      state.adminsListed = action.payload;
    },
    streamOnlyRead: (state, action: PayloadAction<boolean>) => {
      state.streamOnlyListed = action.payload;
    },
    setFilter: (state, action: PayloadAction<PlaceFilter>) => {
      state.filter = action.payload;
    },
    setSortBy: (state, action: PayloadAction<PlaceSort>) => {
      state.sortBy = action.payload;
    },
    setSearchQuery: (state, action: PayloadAction<string>) => {
      state.searchQuery = action.payload;
    },
    setWindow: (state, action: PayloadAction<MetricsWindow>) => {
      state.window = action.payload;
    },
    setPinnedPlace: (state, action: PayloadAction<{ placeId: string; pinned: boolean }>) => {
      const { placeId, pinned } = action.payload;
      const others = state.pinnedPlaceIds.filter($ => $ !== placeId);
      state.pinnedPlaceIds = pinned ? [...others, placeId] : others;
    },
  },
  extraReducers: builder => {
    builder
      .addCase(accountChanged, () => initialState)
      .addCase(loadPinnedPlaces.pending, (state, action) => {
        state.watchlist = {
          address: action.meta.arg.address.toLowerCase(),
          status: 'loading',
          requestId: action.meta.requestId,
        };
      })
      .addCase(loadPinnedPlaces.fulfilled, (state, action) => {
        if (action.meta.requestId !== state.watchlist.requestId) return;
        state.pinnedPlaceIds = action.payload;
        state.watchlist.status = 'succeeded';
      })
      .addCase(loadPinnedPlaces.rejected, (state, action) => {
        if (action.meta.requestId !== state.watchlist.requestId) return;
        state.watchlist.status = 'failed';
      })
      .addCase(fetchPlaces.pending, (state, action) => {
        // A list already shown stays while it is read again.
        if (state.status !== 'succeeded') state.status = 'loading';
        state.error = null;
        state.requestId = action.meta.requestId;
      })
      .addCase(fetchPlaces.fulfilled, (state, action) => {
        if (action.meta.requestId !== state.requestId) return;
        const known = new Map(state.places.map(place => [place.key, place.placeId]));
        state.places = action.payload.map(place => ({
          ...place,
          placeId: place.placeId ?? known.get(place.key) ?? null,
        }));
        state.status = 'succeeded';
      })
      .addCase(fetchPlaces.rejected, (state, action) => {
        if (action.meta.requestId !== state.requestId) return;
        // A failed read again keeps the list it had.
        if (state.status !== 'succeeded') state.status = 'failed';
        state.error = action.error.message || 'Failed to load your places';
      })
      .addCase(fetchPlaceMetrics.pending, (state, action) => {
        state.metrics = { status: 'loading', error: null, requestId: action.meta.requestId };
      })
      .addCase(fetchPlaceMetrics.fulfilled, (state, action) => {
        if (action.meta.requestId !== state.metrics.requestId) return;
        state.metricsByKey = action.payload.metricsByKey;
        state.exportedAt = action.payload.exportedAt;
        state.metrics = { ...state.metrics, status: 'succeeded', error: null };
      })
      .addCase(fetchPlaceMetrics.rejected, (state, action) => {
        if (action.meta.requestId !== state.metrics.requestId) return;
        state.metrics = { ...state.metrics, status: 'failed', error: action.error.message ?? null };
      })
      .addCase(fetchEmptyHoldings.pending, (state, action) => {
        state.holdings = { status: 'loading', error: null, requestId: action.meta.requestId };
      })
      .addCase(fetchEmptyHoldings.fulfilled, (state, action) => {
        if (action.meta.requestId !== state.holdings.requestId) return;
        state.emptyHoldings = action.payload;
        state.holdings = { ...state.holdings, status: 'succeeded', error: null };
        state.holdingsSettled = true;
      })
      .addCase(fetchEmptyHoldings.rejected, (state, action) => {
        if (action.meta.requestId !== state.holdings.requestId) return;
        // A failed read keeps the rows it had.
        state.holdingsSettled = true;
        state.holdings = {
          ...state.holdings,
          status: 'failed',
          error: action.error.message ?? null,
        };
      })
      .addCase(fetchCatalogue.pending, (state, action) => {
        state.catalogue = { status: 'loading', error: null, requestId: action.meta.requestId };
      })
      .addCase(fetchCatalogue.fulfilled, (state, action) => {
        if (action.meta.requestId !== state.catalogue.requestId) return;
        state.places = withPlaceIds(state.places, action.payload);
        state.liveByKey = liveCounts(action.payload);
        state.catalogue = { ...state.catalogue, status: 'succeeded', error: null };
      })
      .addCase(fetchCatalogue.rejected, (state, action) => {
        if (action.meta.requestId !== state.catalogue.requestId) return;
        state.catalogue = {
          ...state.catalogue,
          status: 'failed',
          error: action.error.message ?? null,
        };
      });
  },
});

/**
 * Pins or unpins a place, then saves the account's whole list. Nothing is saved before the stored
 * list has loaded: that save would replace it. A list still loading, or that could not be read, is
 * read again first and the pin applied to it. Rejects when the pin is not on disk, which the
 * snackbar slice reports.
 */
export const togglePin = createAsyncThunk(
  'places/togglePin',
  async (placeId: string, { dispatch, getState }) => {
    const pinned = !getState().places.pinnedPlaceIds.includes(placeId);
    const unread = getState().places.watchlist;
    if ((unread.status === 'failed' || unread.status === 'loading') && unread.address) {
      await dispatch(loadPinnedPlaces({ address: unread.address }));
    }
    dispatch(slice.actions.setPinnedPlace({ placeId, pinned }));
    const { pinnedPlaceIds, watchlist } = getState().places;
    if (watchlist.status === 'failed') throw new Error('The stored watchlist could not be read');
    if (watchlist.status !== 'succeeded' || !watchlist.address) return;
    await dispatch(
      savePinnedPlaces({ address: watchlist.address, placeIds: pinnedPlaceIds }),
    ).unwrap();
  },
);

/** One row of the Places list: the place and what is attached to it. */
export type PlaceRow = {
  place: Place;
  visitors: number | null;
  trend: number | null;
  /** The first day of the week `visitors` counts (UTC, ms). */
  week: number | null;
  live: number | null;
  pinned: boolean;
};

const getState = (state: AppState) => state.places;

export const getRows = createSelector(getState, (state): PlaceRow[] =>
  state.places.map(place => {
    const metrics = state.metricsByKey[place.key];
    const weekly = metrics ? toWeeklyVisitors(metrics, state.exportedAt) : null;
    return {
      place,
      visitors: weekly?.lastWeek ?? null,
      trend: weekly ? weeklyTrend(weekly) : null,
      week: weekly?.week ?? null,
      live: state.liveByKey[place.key] ?? null,
      pinned: state.pinnedPlaceIds.includes(place.key),
    };
  }),
);

const byNumberDesc = (a: number | null, b: number | null) => {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return b - a;
};

/** The rows the list shows: the filter tab, then the search, pinned first, then the sort. */
export function visibleRows(
  rows: PlaceRow[],
  filter: PlaceFilter,
  searchQuery: string,
  sortBy: PlaceSort,
): PlaceRow[] {
  const query = searchQuery.trim().toLowerCase();
  return rows
    .filter(row =>
      filter === 'worlds'
        ? row.place.kind === 'world'
        : filter === 'genesis'
          ? row.place.kind === 'land'
          : filter === 'pinned'
            ? row.pinned
            : true,
    )
    .filter(
      row =>
        !query ||
        row.place.name.toLowerCase().includes(query) ||
        (row.place.world ?? '').toLowerCase().includes(query),
    )
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (sortBy !== 'name') {
        const byVisitors = byNumberDesc(a.visitors, b.visitors);
        if (byVisitors !== 0) return byVisitors;
      }
      return a.place.name.localeCompare(b.place.name);
    });
}

export const getVisibleRows = createSelector(getState, getRows, (state, rows) =>
  visibleRows(rows, state.filter, state.searchQuery, state.sortBy),
);

/** The empty Worlds and LAND the list shows under the places: the filter tab and the search, by name. */
export function visibleHoldings(
  holdings: EmptyHolding[],
  filter: PlaceFilter,
  searchQuery: string,
): EmptyHolding[] {
  const query = searchQuery.trim().toLowerCase();
  return holdings
    .filter(holding =>
      filter === 'worlds'
        ? holding.kind === 'world'
        : filter === 'genesis'
          ? holding.kind === 'land'
          : filter !== 'pinned',
    )
    .filter(holding => !query || holding.name.toLowerCase().includes(query))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const getVisibleHoldings = createSelector(getState, state =>
  visibleHoldings(state.emptyHoldings, state.filter, state.searchQuery),
);

/** A place by its route: its place id, or its key when the catalogue does not list it. */
export const getPlace = (state: AppState, id: string): Place | undefined =>
  state.places.places.find(place => place.placeId === id || place.key === id);

export const getPlaceMetrics = (state: AppState, key: string): LocationMetrics | undefined =>
  state.places.metricsByKey[key];

export const selectors = {
  getRows,
  getVisibleRows,
  getVisibleHoldings,
  getPlace,
  getPlaceMetrics,
};
export const actions = {
  ...slice.actions,
  fetchPlaces,
  fetchPlaceMetrics,
  fetchCatalogue,
  loadPinnedPlaces,
  savePinnedPlaces,
  togglePin,
};
export const reducer = slice.reducer;
