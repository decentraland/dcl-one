import { signedFetch, type SignedFetchRequest } from '~system/SignedFetch';
import { getRealm, type PBRealmInfo } from '~system/Runtime';

// The calls to the scene's comms gatekeeper, which keeps the scene's admins and bans. Each one is
// signed: by the player in their own explorer, by the scene's server on the server. The gatekeeper
// decides what the signer may do.

let realm: PBRealmInfo | undefined;

/** Reads the realm once. `isPreview` and the service addresses need it, so call it at the start. */
export async function loadRealm(): Promise<void> {
  if (realm) return;
  try {
    realm = (await getRealm({})).realmInfo;
  } catch (error) {
    console.error('[admin-tools] the realm could not be read:', error);
  }
}

/** A local preview, which has no gatekeeper. Everybody is an admin there. */
export const isPreview = () => !!realm?.isPreview;

const domain = () => (!realm || realm.networkId === 1 ? 'org' : 'zone');

/** Where the asset packs' pictures are hosted. */
export const getContentUrl = () => `https://builder-items.decentraland.${domain()}`;

// Decentraland's own hosts, where each service has a host of its own.
const DECENTRALAND_HOST = /^(?:[a-z0-9-]+\.)*decentraland\.(?:org|zone|today)$/i;

/**
 * The gatekeeper's address. On a Decentraland realm it has its own host. Any other realm is a node
 * that serves it under its own origin.
 */
function gatekeeperUrl(path: string): string {
  const origin = /^https?:\/\/[^/?#]+/i.exec(realm?.baseUrl ?? '')?.[0];
  const host = origin?.replace(/^https?:\/\//i, '').replace(/:\d+$/, '');
  return host && !DECENTRALAND_HOST.test(host)
    ? `${origin}/comms-gatekeeper${path}`
    : `https://comms-gatekeeper.decentraland.${domain()}${path}`;
}

/** The error's text, or the answer. */
export type Result<T> = [error: string, value: null] | [error: null, value: T];

async function call<T>(path: string, init?: SignedFetchRequest['init']): Promise<Result<T>> {
  await loadRealm();
  if (isPreview()) return ['Try again in Genesis/World. LocalPreview not supported.', null];
  try {
    const answer = await signedFetch({ url: gatekeeperUrl(path), init });
    if (!answer.ok) return [answer.body || `The server answered ${answer.status}.`, null];
    return [null, JSON.parse(answer.body || '{}') as T];
  } catch (error) {
    return [error instanceof Error ? error.message : String(error), null];
  }
}

const send = (path: string, method: 'POST' | 'DELETE', body: object) =>
  call<unknown>(path, { method, headers: {}, body: JSON.stringify(body) });

type ListedAdmin = { name: string; admin: string; canBeRemoved: boolean };
type ListedBan = { bannedAddress: string; name: string };

export async function getSceneAdmins(): Promise<Result<ListedAdmin[]>> {
  const [error, admins] = await call<ListedAdmin[]>('/scene-admin');
  if (error !== null) return [error, null];
  // An answer of another shape says nothing about who the admins are.
  return Array.isArray(admins) ? [null, admins] : ['The admin list could not be read.', null];
}

export const postSceneAdmin = (admin: { admin: string } | { name: string }) =>
  send('/scene-admin', 'POST', admin);

export const deleteSceneAdmin = (address: string) =>
  send('/scene-admin', 'DELETE', { admin: address });

export const getSceneBans = () => call<{ results?: ListedBan[] }>('/scene-bans');

export const postSceneBan = (ban: { banned_address: string } | { banned_name: string }) =>
  send('/scene-bans', 'POST', ban);

export const deleteSceneBan = (address: string) =>
  send('/scene-bans', 'DELETE', { banned_address: address });
