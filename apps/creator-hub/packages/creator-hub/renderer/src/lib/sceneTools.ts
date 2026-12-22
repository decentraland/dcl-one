import { localStorageGetIdentity } from '@dcl/single-sign-on-client';

import { config } from '/@/config';

import { AuthServerProvider } from './auth';
import type { AuthIdentity } from './identity';
import { coordsToId } from './land';
import type { Place } from './places';
import { type Metadata, signedFetch } from './signedFetch';

/**
 * Scene management from the Creator Hub: the gatekeeper's admin, ban, stream key, screen and
 * presenter routes, and world storage.
 *
 * Gatekeeper requests sign as the creator tool (`dcl:creator-tool`) with the scene metadata a
 * scene's own request carries: the realm, the active deployment as `sceneId` and the base parcel.
 * The gatekeeper binds them to the scene deployed there and decides on the wallet that signed, as
 * it does for the in-world Admin Tools. The Creator Hub never signs as the scene.
 */
export const CREATOR_TOOL_SIGNER = 'dcl:creator-tool';

const GATEKEEPER_URL = () => config.get('COMMS_GATEKEEPER_URL');

/** Whether this network names a gatekeeper the Creator Hub can manage scenes through. */
export const hasGatekeeper = () => Boolean(GATEKEEPER_URL());
const STORAGE_URL = () => config.get('WORLDS_STORAGE_SERVICE_URL');
const PEER_URL = () => config.get('PEER_URL');

/** The scene a request is about: what the place list knows of its active deployment. */
export type SceneTarget = Pick<Place, 'world' | 'base' | 'entityId'>;

/** A refused or failed request: the HTTP status (0 when it never got an answer) and the reason. */
export class SceneToolError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'SceneToolError';
  }

  /** The server refused this wallet; the section becomes read-only. */
  get refused() {
    return this.status === 401 || this.status === 403;
  }
}

export const isNotConfigured = (error: unknown) =>
  error instanceof SceneToolError && error.status === -1;

let genesisRealm: Promise<string> | null = null;

/** The realm name of Genesis City on this network, from the catalyst's `/about`. */
function genesisRealmName(): Promise<string> {
  genesisRealm ??= fetch(`${PEER_URL()}/about`)
    .then(async response => {
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`The catalyst answered ${response.status}`);
      }
      return response.json();
    })
    .then(about => about?.configurations?.realmName || 'main')
    // An unreachable catalyst is not cached, so the next request asks again.
    .catch(() => {
      genesisRealm = null;
      return 'main';
    });
  return genesisRealm;
}

function currentIdentity(): AuthIdentity {
  const address = AuthServerProvider.getAccount();
  const identity = address ? (localStorageGetIdentity(address) as AuthIdentity | null) : null;
  if (!identity || new Date(identity.expiration).getTime() <= Date.now()) {
    throw new SceneToolError(401, 'Sign in again to manage this scene.');
  }
  return identity;
}

/** The metadata a creator-tool request signs: `realmName`, `sceneId` and `parcel`. */
export async function creatorToolMetadata(target: SceneTarget): Promise<Metadata> {
  const realmName = target.world ?? (await genesisRealmName());
  return {
    signer: CREATOR_TOOL_SIGNER,
    realmName,
    realm: { serverName: realmName },
    sceneId: target.entityId,
    parcel: coordsToId(target.base.x, target.base.y),
  };
}

/** The metadata world storage reads: the world as realm, and the base parcel. */
export function storageMetadata(target: Pick<Place, 'world' | 'base'>): Metadata {
  const parcel = coordsToId(target.base.x, target.base.y);
  return target.world
    ? { realm: { serverName: target.world }, realmName: target.world, parcel }
    : { parcel };
}

async function reasonOf(response: Response): Promise<string> {
  const text = await response.text().catch(() => '');
  try {
    const body = JSON.parse(text);
    return body?.error || body?.message || text || `HTTP ${response.status}`;
  } catch {
    return text || `HTTP ${response.status}`;
  }
}

async function send<T>(
  base: string,
  path: string,
  method: string,
  metadata: Metadata,
  body?: unknown,
): Promise<T> {
  if (!base) throw new SceneToolError(-1, 'This network has no scene management service.');
  let response: Response;
  try {
    response = await signedFetch(`${base}${path}`, {
      method,
      identity: currentIdentity(),
      metadata,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (error) {
    if (error instanceof SceneToolError) throw error;
    throw new SceneToolError(0, error instanceof Error ? error.message : String(error));
  }
  if (!response.ok) throw new SceneToolError(response.status, await reasonOf(response));
  const text = await response.text();
  return (text ? JSON.parse(text) : null) as T;
}

/** The gatekeeper's answers when the signed scene is not the one deployed at the place now. */
const STALE_SCENE = ['Invalid signed scene context', 'Signed scene is not currently deployed'];

const isStaleScene = (error: unknown) =>
  error instanceof SceneToolError &&
  error.status === 400 &&
  STALE_SCENE.some(reason => error.message.startsWith(reason));

/**
 * Sends a gatekeeper request for `target`. A stale-scene answer can mean the scene was published
 * again since the place list was read; `refresh` reads the deployment again, and the request is
 * retried once with it when it changed. Any other 400 is the request's own error.
 */
export async function gatekeeper<T>(
  target: SceneTarget,
  method: string,
  path: string,
  body?: unknown,
  refresh?: () => Promise<SceneTarget | null>,
): Promise<T> {
  try {
    return await send<T>(GATEKEEPER_URL(), path, method, await creatorToolMetadata(target), body);
  } catch (error) {
    if (!isStaleScene(error) || !refresh) throw error;
    const fresh = await refresh();
    if (!fresh || fresh.entityId === target.entityId) throw error;
    return send<T>(GATEKEEPER_URL(), path, method, await creatorToolMetadata(fresh), body);
  }
}

/** An admin of the scene. The owner and the LAND's managers are listed with `canBeRemoved: false`. */
export type SceneAdmin = {
  admin: string;
  name?: string;
  added_by?: string;
  /** Epoch milliseconds. */
  created_at?: number;
  canBeRemoved?: boolean;
};

export type SceneBan = { bannedAddress: string; name?: string };

export type StreamAccess = {
  streaming_url: string;
  streaming_key: string;
  created_at: number;
  ends_at: number;
};

export type StoredScreen = {
  entity: number;
  src: string;
  playing?: boolean;
  volume?: number;
  loop?: boolean;
  source?: 'live' | 'dcl-cast';
};

type Refresh = () => Promise<SceneTarget | null>;

/**
 * One of the signed-in wallet's own admin grants: the place it names (a Genesis scene's base
 * parcel `x,y`, or a world scene's place identity) and, for an active world scene, that scene.
 */
export type AdminGrant = {
  place_id: string;
  added_by: string;
  /** Epoch milliseconds. */
  created_at: number;
  world?: string;
  entity_id?: string;
  parcels?: string[];
};

/** The places the signed-in wallet is an explicit admin of, signed as the creator tool alone. */
export async function ownAdminGrants(): Promise<AdminGrant[]> {
  const body = await send<{ places?: AdminGrant[] } | null>(
    GATEKEEPER_URL(),
    '/scene-admin/places',
    'GET',
    { signer: CREATOR_TOOL_SIGNER },
  );
  return body?.places ?? [];
}

export const sceneAdmins = {
  list: (t: SceneTarget, r?: Refresh) =>
    gatekeeper<SceneAdmin[]>(t, 'GET', '/scene-admin', undefined, r),
  add: (t: SceneTarget, admin: string, r?: Refresh) =>
    gatekeeper(t, 'POST', '/scene-admin', { admin }, r),
  remove: (t: SceneTarget, admin: string, r?: Refresh) =>
    gatekeeper(t, 'DELETE', '/scene-admin', { admin }, r),
};

/** The most a list route answers at once, on both the gatekeeper and the storage server. */
const PAGE = 100;
/** The storage server refuses offsets past this; nothing here lists that many. */
const MAX_OFFSET = 100_000;

/** Every row of a list route, page after page, until a short page or the reported total. */
export async function allPages<T>(
  page: (offset: number) => Promise<{ rows: T[]; total?: number }>,
): Promise<T[]> {
  const rows: T[] = [];
  for (let offset = 0; offset <= MAX_OFFSET; offset += PAGE) {
    const answer = await page(offset);
    rows.push(...answer.rows);
    if (answer.rows.length < PAGE) break;
    if (answer.total !== undefined && rows.length >= answer.total) break;
  }
  return rows;
}

export const sceneBans = {
  list: (t: SceneTarget, r?: Refresh) =>
    allPages(async offset => {
      const answer = await gatekeeper<{ results?: SceneBan[]; total?: number } | null>(
        t,
        'GET',
        `/scene-bans?limit=${PAGE}&offset=${offset}`,
        undefined,
        r,
      );
      return { rows: answer?.results ?? [], total: answer?.total };
    }),
  add: (t: SceneTarget, bannedAddress: string, r?: Refresh) =>
    gatekeeper(t, 'POST', '/scene-bans', { banned_address: bannedAddress }, r),
  remove: (t: SceneTarget, bannedAddress: string, r?: Refresh) =>
    gatekeeper(t, 'DELETE', '/scene-bans', { banned_address: bannedAddress }, r),
};

/** The gatekeeper's answer for a stream key past its expiry that it has not retired yet. */
const STREAM_KEY_EXPIRED = 'Streaming access has expired';

/** A stream key the gatekeeper reports as expired. */
export const EXPIRED_STREAM_KEY = 'expired' as const;

export const streamAccess = {
  /** The active stream key, `'expired'` when it has run out, or `null` when the scene has none. */
  get: async (
    t: SceneTarget,
    r?: Refresh,
  ): Promise<StreamAccess | typeof EXPIRED_STREAM_KEY | null> => {
    try {
      const access = await gatekeeper<StreamAccess>(t, 'GET', '/scene-stream-access', undefined, r);
      return access.ends_at <= Date.now() ? EXPIRED_STREAM_KEY : access;
    } catch (error) {
      if (error instanceof SceneToolError && error.status === 404) {
        return error.message === STREAM_KEY_EXPIRED ? EXPIRED_STREAM_KEY : null;
      }
      throw error;
    }
  },
  create: (t: SceneTarget, r?: Refresh) =>
    gatekeeper<StreamAccess>(t, 'POST', '/scene-stream-access', undefined, r),
  /**
   * A fresh key for an expired one, with a new expiry. The gatekeeper renews on the same request
   * that creates a key, and answers the current key while it has not expired.
   */
  renew: (t: SceneTarget, r?: Refresh) =>
    gatekeeper<StreamAccess>(t, 'POST', '/scene-stream-access', undefined, r),
  /** A new key in place of the current one. */
  reset: (t: SceneTarget, r?: Refresh) =>
    gatekeeper<StreamAccess>(t, 'PUT', '/scene-stream-access', undefined, r),
  revoke: (t: SceneTarget, r?: Refresh) =>
    gatekeeper(t, 'DELETE', '/scene-stream-access', undefined, r),
};

export const sceneScreens = {
  list: async (t: SceneTarget, r?: Refresh) =>
    (
      await gatekeeper<{ screens?: StoredScreen[] } | null>(
        t,
        'GET',
        '/scene-screens',
        undefined,
        r,
      )
    )?.screens?.filter(
      screen => Number.isInteger(screen?.entity) && typeof screen.src === 'string',
    ) ?? [],
  put: (t: SceneTarget, screen: StoredScreen, r?: Refresh) =>
    gatekeeper(t, 'PUT', '/scene-screens', screen, r),
};

export const presenters = {
  /** The presenters, or `null` when the scene has no stream key, which presenters need first. */
  list: async (t: SceneTarget, r?: Refresh): Promise<string[] | null> => {
    try {
      const answer = await gatekeeper<{ presenters?: string[] } | null>(
        t,
        'GET',
        '/cast/presenters',
        undefined,
        r,
      );
      return answer?.presenters ?? [];
    } catch (error) {
      if (error instanceof SceneToolError && error.status === 404) return null;
      throw error;
    }
  },
  add: (t: SceneTarget, identity: string, r?: Refresh) =>
    gatekeeper(t, 'PUT', `/cast/presenters/${encodeURIComponent(identity)}`, undefined, r),
  remove: (t: SceneTarget, identity: string, r?: Refresh) =>
    gatekeeper(t, 'DELETE', `/cast/presenters/${encodeURIComponent(identity)}`, undefined, r),
};

export type StorageValue = { key: string; value: unknown };
export type StorageUsage = { usedBytes: number; maxTotalSizeBytes: number };

type Listing<T> = { data?: T[]; pagination?: { total?: number } } | null;

const storage = <T>(t: SceneTarget, path: string, method = 'GET', body?: unknown) =>
  send<T>(STORAGE_URL(), path, method, storageMetadata(t), body);

const storageList = <T>(t: SceneTarget, path: string) =>
  allPages(async offset => {
    const answer = await storage<Listing<T>>(t, `${path}?limit=${PAGE}&offset=${offset}`);
    return { rows: answer?.data ?? [], total: answer?.pagination?.total };
  });

/** World storage, signed by the wallet itself with the scene's realm and base parcel. */
export const sceneStorage = {
  values: async (t: SceneTarget) => storageList<StorageValue>(t, '/values'),
  deleteValue: (t: SceneTarget, key: string) =>
    storage(t, `/values/${encodeURIComponent(key)}`, 'DELETE'),
  /** The addresses of the players with saved values. */
  players: async (t: SceneTarget) => storageList<string>(t, '/players'),
  playerValues: async (t: SceneTarget, address: string) =>
    storageList<StorageValue>(t, `/players/${encodeURIComponent(address)}/values`),
  /** The names of the environment values; their values are never answered. */
  envKeys: (t: SceneTarget) => storageList<string>(t, '/env'),
  putEnv: (t: SceneTarget, key: string, value: string) =>
    storage(t, `/env/${encodeURIComponent(key)}`, 'PUT', { value }),
  deleteEnv: (t: SceneTarget, key: string) =>
    storage(t, `/env/${encodeURIComponent(key)}`, 'DELETE'),
  usage: (t: SceneTarget) => storage<StorageUsage>(t, '/usage/world'),
};
