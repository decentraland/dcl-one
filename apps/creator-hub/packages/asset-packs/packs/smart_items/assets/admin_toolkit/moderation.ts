import { reportAdminsEdited } from './client';
import {
  deleteSceneAdmin,
  deleteSceneBan,
  getSceneAdmins,
  getSceneBans,
  isPreview,
  postSceneAdmin,
  postSceneBan,
} from './gatekeeper';

// The scene's admin and ban lists, what the moderation tab asks the gatekeeper for, and what it
// tells the admin about the answer. The gatekeeper checks each request itself: the admin's own
// explorer signs it.

/** A scene admin as the panel lists them. Owners and LAND operators can't be removed. */
export type SceneAdmin = {
  name?: string;
  address: string;
  canBeRemoved: boolean;
};

export type BannedUser = {
  bannedAddress: string;
  name: string;
};

let admins: SceneAdmin[] = [];
let bans: BannedUser[] = [];
/** Reads of the admin list started so far, and the one that gave the list above. */
let adminReads = 0;
let adminsFrom = 0;
/** The same for the ban list. */
let banReads = 0;
let bansFrom = 0;

export const sceneAdmins = (): readonly SceneAdmin[] => admins;
export const bannedUsers = (): readonly BannedUser[] => bans;

/** Whether the panel shows for this player. The server checks each change again. */
export const isAdmin = (address: string | undefined) =>
  !!address && (isPreview() || admins.some(admin => admin.address === address.toLowerCase()));

/** Reads the admin list again, and returns whether it could. After a failed read the last one stays. */
export async function refreshAdmins(): Promise<boolean> {
  if (isPreview()) return true;
  const read = ++adminReads;
  const [error, list] = await getSceneAdmins();
  // A newer read that worked has the last word, whichever answer comes first.
  if (read < adminsFrom) return true;
  if (error !== null) {
    console.error('[admin-tools] the admin list could not be read:', error);
    return false;
  }
  adminsFrom = read;
  admins = list
    .map(({ name, admin, canBeRemoved }) => ({
      name,
      address: admin.toLowerCase(),
      canBeRemoved,
    }))
    .sort((a, b) => Number(a.canBeRemoved) - Number(b.canBeRemoved));
  return true;
}

/** Reads the ban list again. Only an admin may read it. After a failed read the last one stays. */
export async function refreshBans(): Promise<void> {
  const read = ++banReads;
  const [error, list] = await getSceneBans();
  if (read < bansFrom) return;
  if (error !== null) {
    console.error('[admin-tools] the ban list could not be read:', error);
    return;
  }
  bansFrom = read;
  bans = list.results ?? [];
}

// An edit is done once the gatekeeper took it. The lists are read again after that, and nobody waits
// for them: a read can be slow, or never end.
function adminsEdited() {
  reportAdminsEdited();
  void refreshAdmins();
}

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

/** Makes `target` an admin of the scene, then has every admin's panel and the server read the admin list again. */
export async function addAdmin(admins: readonly SceneAdmin[], target: Target): Promise<Outcome> {
  // The panel knows the admins already, so it says so before it asks the gatekeeper.
  if (listedAdmin(admins, target)) return { ok: false, message: alreadyAdmin(target) };
  const [error] = await postSceneAdmin('address' in target ? { admin: target.address } : target);
  if (error) return { ok: false, message: addAdminRefusal(error, target) };
  adminsEdited();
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
  void refreshBans();
  return { ok: true, message: `${who(target)} is banned from this scene.` };
}

/** Removes an admin, then has every admin's panel and the server read the admin list again. */
export async function removeAdmin(address: string): Promise<string | undefined> {
  const [error] = await deleteSceneAdmin(address);
  if (error) return refusalText(error) || 'We were unable to remove this admin';
  admins = admins.filter(admin => admin.address !== address.toLowerCase());
  adminsEdited();
  return undefined;
}

/** Lifts a ban, then refreshes the ban list. */
export async function unbanUser(address: string): Promise<boolean> {
  if (!address) return false;
  const [error] = await deleteSceneBan(address);
  if (error) return false;
  bans = bans.filter(ban => ban.bannedAddress.toLowerCase() !== address.toLowerCase());
  void refreshBans();
  return true;
}
