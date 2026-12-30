import type { Result } from '../fetch-utils';
import { serviceUrl, wrapSignedFetch } from '../fetch-utils';

const URLS = () => ({
  SCENE_ADMIN: serviceUrl('comms-gatekeeper', '/scene-admin'),
  SCENE_BAN: serviceUrl('comms-gatekeeper', '/scene-bans'),
});

type SceneAdminResponse = {
  id: string;
  name: string;
  admin: string;
  active: string;
  canBeRemoved: boolean;
};

export type SceneBanUser = {
  bannedAddress: string;
  name: string;
};

type SceneBansListResponse = {
  results: SceneBanUser[];
  total: number;
  page: number;
  pages: number;
  limit: number;
};

export async function getSceneAdmins(): Promise<Result<SceneAdminResponse[], string>> {
  return wrapSignedFetch<SceneAdminResponse[]>({ url: URLS().SCENE_ADMIN });
}

export async function postSceneAdmin<T = unknown>(adminData: { admin: string } | { name: string }) {
  return wrapSignedFetch<T>({
    url: URLS().SCENE_ADMIN,
    init: {
      method: 'POST',
      headers: {},
      body: JSON.stringify(adminData),
    },
  });
}

export async function deleteSceneAdmin<T = unknown>(address: string) {
  return wrapSignedFetch<T>({
    url: URLS().SCENE_ADMIN,
    init: {
      method: 'DELETE',
      headers: {},
      body: JSON.stringify({ admin: address }),
    },
  });
}

export async function postSceneBan<T = unknown>(
  banData: { banned_address: string } | { banned_name: string },
) {
  return wrapSignedFetch<T>({
    url: URLS().SCENE_BAN,
    init: {
      method: 'POST',
      headers: {},
      body: JSON.stringify(banData),
    },
  });
}

/** Every ban of the scene, newest first, and how many there are. The server answers them in pages. */
export async function getSceneBans(): Promise<
  Result<{ bans: SceneBanUser[]; total: number }, string>
> {
  const bans = new Map<string, SceneBanUser>();
  let rows = 0;
  let total = 0;
  for (;;) {
    const [error, page] = await wrapSignedFetch<Partial<SceneBansListResponse>>({
      url: rows ? `${URLS().SCENE_BAN}?offset=${rows}` : URLS().SCENE_BAN,
    });
    if (error !== null && !rows) return [error, null];
    const results = page?.results ?? [];
    total = page?.total ?? total;
    const known = bans.size;
    for (const ban of results) bans.set(ban.bannedAddress, ban);
    rows += results.length;
    // A page with nothing new ends it too: a server can ignore the offset, and a later page can fail.
    if (bans.size === known || rows >= total) return [null, { bans: [...bans.values()], total }];
  }
}

export async function deleteSceneBan<T = unknown>(address: string) {
  return wrapSignedFetch<T>({
    url: URLS().SCENE_BAN,
    init: {
      method: 'DELETE',
      headers: {},
      body: JSON.stringify({ banned_address: address }),
    },
  });
}
