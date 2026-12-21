import {
  fetchAndSyncSceneAdmins,
  fetchSceneBans,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/index';
import {
  deleteSceneAdmin,
  deleteSceneBan,
  postSceneAdmin,
  postSceneBan,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/ModerationControl/api';

// What the moderation tab sends and what it tells the admin about the answer. The calls to the
// scene's comms gatekeeper (signed by the scene) and the admin and ban lists they refresh come from
// @dcl/asset-packs; this file decides what to send and which message to show.

/** A scene admin as the panel lists them. Owners and LAND operators can't be removed. */
export type SceneAdmin = {
  name?: string;
  address: string;
  role?: 'owner' | 'operator' | 'admin';
  verified?: boolean;
  canBeRemoved: boolean;
};

export type BannedUser = {
  bannedAddress: string;
  name: string;
};

/** The admin typed a NAME or a wallet address. */
export type Target = { address: string } | { name: string };

const ADDRESS = /^0x[a-fA-F0-9]{40}$/;
// A NAME has 15 characters at most, so anything longer is read as an address.
const NAME_MAX = 15;

export const TRY_AGAIN = 'Please try again with a valid NAME or wallet address.';

/** What the admin typed, as something to send, or why it can't be sent. */
export function parseTarget(typed: string): { target: Target } | { error: string } {
  const value = typed.trim();
  if (value.length <= 2) return { error: 'Provide a valid address or NAME' };
  if (value.length <= NAME_MAX) return { target: { name: value } };
  if (!ADDRESS.test(value)) return { error: 'Provide a valid address format' };
  return { target: { address: value } };
}

/** How a message names the user: the NAME, or the address cut to its ends. */
export function who(target: Target): string {
  if ('name' in target) return target.name;
  const { address } = target;
  return `${address.slice(0, 6)}...${address.slice(-4)}`;
}

/** The listed admin that `target` names, comparing addresses and NAMEs without case. */
function listedAdmin(admins: readonly SceneAdmin[], target: Target): SceneAdmin | undefined {
  if ('address' in target) {
    const address = target.address.toLowerCase();
    return admins.find(admin => admin.address.toLowerCase() === address);
  }
  const name = target.name.toLowerCase();
  return admins.find(admin => !!admin.name && admin.name.toLowerCase() === name);
}

/** The text of an error the gatekeeper answered, read from its JSON body when it has one. */
function refusalText(body: string): string {
  try {
    const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
    return [parsed.error, parsed.message].filter(part => typeof part === 'string').join(' ');
  } catch {
    return body;
  }
}

const isAlreadyAdmin = (text: string) =>
  // The address is an owner, an admin or has rights on the scene's LAND or World.
  text.includes('cannot add this address as an admin') ||
  text.includes('address with scene privileges');
const isBanned = (text: string) => text.includes('banned');
const isUnknownName = (text: string) =>
  text.includes('name owner not found') || text.includes('could not find the owner of the name');
const isLocalPreview = (text: string) => text.includes('localpreview not supported');

/** The message for a refused Add admin. */
function addAdminRefusal(body: string, target: Target): string {
  const text = refusalText(body).toLowerCase();
  if (isAlreadyAdmin(text)) return alreadyAdmin(target);
  if (isBanned(text)) return `${who(target)} is banned from this scene. Unban them first.`;
  if (isUnknownName(text)) return `Nobody owns the NAME ${who(target)}.`;
  if (isLocalPreview(text)) return refusalText(body);
  return TRY_AGAIN;
}

/** The message for a refused ban. */
function banRefusal(body: string, target: Target): string {
  const text = refusalText(body).toLowerCase();
  if (text.includes('cannot ban this address')) {
    return `${who(target)} has permissions on this scene and can't be banned.`;
  }
  if (isUnknownName(text)) return `Nobody owns the NAME ${who(target)}.`;
  if (isLocalPreview(text)) return refusalText(body);
  return TRY_AGAIN;
}

const alreadyAdmin = (target: Target) => `${who(target)} is already an admin of this scene.`;

/** What came of a request: a message for the admin, and whether it was done. */
export type Outcome = { ok: boolean; message: string };

/** Makes `target` an admin of the scene, then refreshes the admin list on every admin's panel. */
export async function addAdmin(admins: readonly SceneAdmin[], target: Target): Promise<Outcome> {
  // The panel knows the admins already, so it says so before it asks the gatekeeper.
  if (listedAdmin(admins, target)) return { ok: false, message: alreadyAdmin(target) };
  const [error] = await postSceneAdmin('address' in target ? { admin: target.address } : target);
  if (error) return { ok: false, message: addAdminRefusal(error, target) };
  await fetchAndSyncSceneAdmins();
  return { ok: true, message: `${who(target)} is now an admin of this scene.` };
}

/** Bans `target` from the scene, then refreshes the ban list. */
export async function banUser(admins: readonly SceneAdmin[], target: Target): Promise<Outcome> {
  if (listedAdmin(admins, target)) {
    return {
      ok: false,
      message: 'Admin users cannot be banned. Remove them from the Admin list first.',
    };
  }
  const [error] = await postSceneBan(
    'address' in target ? { banned_address: target.address } : { banned_name: target.name },
  );
  if (error) return { ok: false, message: banRefusal(error, target) };
  await fetchSceneBans();
  return { ok: true, message: `${who(target)} is banned from this scene.` };
}

/** Removes an admin, then refreshes the admin list on every admin's panel. */
export async function removeAdmin(address: string): Promise<string | undefined> {
  const [error] = await deleteSceneAdmin(address);
  if (error) return refusalText(error) || 'We were unable to remove this admin';
  await fetchAndSyncSceneAdmins();
  return undefined;
}

/** Lifts a ban, then refreshes the ban list. */
export async function unbanUser(address: string): Promise<boolean> {
  if (!address) return false;
  const [error] = await deleteSceneBan(address);
  if (error) return false;
  await fetchSceneBans();
  return true;
}

/** Reads the ban list again, as the list dialog opens. */
export function refreshBans(): Promise<void> {
  return fetchSceneBans();
}
