import { asAddress } from "../profile/address";
import { sendJSON, type RequestOpts } from "./client";
import { parseProfileEnvelope, profileFaceUrl } from "./profile";

export type MemberProfile = { name: string; picture: string | null; claimed: boolean | null };

/**
 * The node's batch of profiles for a name and a face: `/lambdas/profiles`' answer (`{ ids }` in,
 * `[{ timestamp, avatars }]` out) with the claimed-name check and every avatar's items left out, so
 * it reads no item ownership.
 */
export const PROFILE_FACES_PATH = "/shop-api/v1/profiles/faces";
export const memberName = (name: string) => asAddress(name) ? "" : name.trim();

export async function fetchCommunityProfiles(addresses: string[], opts: RequestOpts = {}) {
  const profiles: Record<string, MemberProfile> = {};
  for (let i = 0; i < addresses.length; i += 100) {
    const batch = await sendJSON<unknown[]>(PROFILE_FACES_PATH, { ...opts, body: { ids: addresses.slice(i, i + 100) } });
    for (const envelope of batch ?? []) {
      // One unreadable profile must not cost the rest of its batch their names.
      let avatars;
      try {
        avatars = parseProfileEnvelope(envelope).avatars;
      } catch {
        continue;
      }
      for (const avatar of avatars) {
        const address = asAddress(avatar.ethAddress) ?? asAddress(avatar.userId);
        if (address) profiles[address] = { name: memberName(avatar.name ?? ""), picture: profileFaceUrl(avatar), claimed: avatar.hasClaimedName };
      }
    }
  }
  return profiles;
}
