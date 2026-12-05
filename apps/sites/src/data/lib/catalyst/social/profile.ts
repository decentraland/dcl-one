import { getAvatarBackgroundColor, getDisplayName } from "@web-core/profile/avatarColor";
import { withDeadline } from "@/core/lib/deadline";

import { profileFaceUrl, profileSnapshotUrl } from "../../auth/profile-face-url";
import { siteUrl } from "../bases";
import { getJSON, postPublicJSON } from "../client";
import type { GetOptions } from "../client";
import { z } from "zod";
import { absentWhenNull } from "../absent";
import { NameColorSchema } from "../generated-schemas/communities";
import { ETH_ADDRESS_RE } from "../format/address";

export function normalizeAddress(addr: string | null | undefined): string {
  return (addr ?? "").trim().toLowerCase();
}

export function isEthAddress(addr: string): boolean {
  return ETH_ADDRESS_RE.test(addr.trim());
}

const Color3Schema = NameColorSchema.partial().passthrough();

const LinkSchema = z.object({
  title: z.string(),
  url: z.string(),
});

const AvatarInfoSchema = z
  .object({
    wearables: z.array(z.string()).optional(),
    snapshots: absentWhenNull(
      z.object({ face256: z.string().optional(), body: z.string().optional() }).passthrough(),
    ),
  })
  .passthrough();

const AvatarSchema = z
  .object({
    name: z.string(),
    hasClaimedName: z.boolean(),
    nameColor: absentWhenNull(z.union([Color3Schema, z.string()])),
    description: z.string(),
    links: absentWhenNull(z.array(LinkSchema)),
    country: absentWhenNull(z.string()),
    gender: absentWhenNull(z.string()),
    pronouns: absentWhenNull(z.string()),
    relationshipStatus: absentWhenNull(z.string()),
    sexualOrientation: absentWhenNull(z.string()),
    language: absentWhenNull(z.string()),
    profession: absentWhenNull(z.string()),
    birthdate: absentWhenNull(z.number()),
    realName: absentWhenNull(z.string()),
    hobbies: absentWhenNull(z.string()),
    ethAddress: z.string().optional(),
    userId: z.string().optional(),
    avatar: AvatarInfoSchema.optional(),
  })
  .passthrough();
type Avatar = z.infer<typeof AvatarSchema>;

const ProfileEnvelopeSchema = z
  .object({
    avatars: z.array(AvatarSchema),
    timestamp: z.number().optional(),
  })
  .passthrough();
type ProfileEnvelope = z.infer<typeof ProfileEnvelopeSchema>;

function parseProfileEnvelope(raw: unknown): ProfileEnvelope {
  return ProfileEnvelopeSchema.parse(raw);
}

export async function fetchProfile(
  address: string,
  opts: GetOptions = {},
): Promise<Avatar | null> {
  const raw = await getJSON<unknown>(
    `/lambdas/profile/${encodeURIComponent(normalizeAddress(address))}`,
    opts,
  );
  const env = parseProfileEnvelope(raw);
  return env.avatars[0] ?? null;
}

/** How long the setup's profile check may hold a new account before it goes on without an answer. */
const PROFILE_STATE_TIMEOUT_MS = 10_000;

export type ProfileState = "complete" | "incomplete" | "unknown";

export type ProfileStateOptions = {
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  /** The Decentraland peer of this node's network (`daoPeerUrl`), or null when the network is not known. */
  daoPeer: string | null;
};

/**
 * Whether `address` has a deployed profile whose first avatar has a name, even an empty one. This node is read first
 * (its active entity on the content server, which answers an error when it can't read); a named profile there is
 * enough. This node may not hold an older profile, so no profile here counts only once the Decentraland peer of its
 * network answers that it has none either. "unknown" when either can't say, or no peer is known, which never counts
 * as no profile.
 */
export async function profileState(
  address: string,
  { signal, fetchImpl, daoPeer }: ProfileStateOptions,
): Promise<ProfileState> {
  const account = normalizeAddress(address);
  try {
    const entities = await postPublicJSON(
      "/content/entities/active",
      { pointers: [account] },
      { signal: withDeadline(PROFILE_STATE_TIMEOUT_MS, signal), fetchImpl },
    );
    if (!Array.isArray(entities)) return "unknown";
    if (hasNamedProfile(entities)) return "complete";
  } catch {
    return "unknown";
  }
  if (!daoPeer) return "unknown";
  return daoProfileState(daoPeer, account, signal, fetchImpl);
}

/**
 * The Decentraland peer's answer: a profile in a 200, no profile only in its own not-found (a 404 whose `message` or
 * `error` says "profile not found", as the peers answer `{"error":"Not Found","message":"Profile not found"}`), or
 * "unknown" for anything else, a bare 404 from a proxy or a missing route included.
 */
async function daoProfileState(
  daoPeer: string,
  account: string,
  signal?: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<ProfileState> {
  try {
    const response = await fetchImpl(`${daoPeer}/lambdas/profiles/${account}`, {
      signal: withDeadline(PROFILE_STATE_TIMEOUT_MS, signal),
    });
    if (response.status !== 200 && response.status !== 404) return "unknown";
    const body = (await response.json().catch(() => null)) as { avatars?: unknown; error?: unknown; message?: unknown } | null;
    if (response.status === 200) {
      if (!Array.isArray(body?.avatars)) return "unknown";
      return (body.avatars[0] as { name?: unknown } | undefined)?.name !== undefined ? "complete" : "incomplete";
    }
    const notFound = [body?.message, body?.error].some(
      (text) => typeof text === "string" && /profile not found/i.test(text),
    );
    return notFound ? "incomplete" : "unknown";
  } catch {
    return "unknown";
  }
}

/** Whether a profile entity list holds one whose first avatar has a name, even an empty one. */
export function hasNamedProfile(entities: unknown[]): boolean {
  return entities.some((entity) => {
    const avatars = (entity as { metadata?: { avatars?: unknown } } | null)?.metadata?.avatars;
    return Array.isArray(avatars) && (avatars[0] as { name?: unknown } | undefined)?.name !== undefined;
  });
}

type ProfileInfoField = { key: string; label: string; value: string; icon: string };
type ProfileLink = { title: string; url: string };
export type ProfileVM = {
  address: string;
  name: string;
  hasClaimedName: boolean;
  nameColor: string;
  avatarUrl?: string;
  /** The full-body snapshot URL, local/content-store path, data URL, or empty. */
  bodyUrl: string;
  mutualCount: number;
  bio: string;
  accountUrl: string;
  info: ProfileInfoField[];
  links: ProfileLink[];
  equipped: unknown[];
  /** The on-chain items the avatar wears, as item URNs (no token id), in the order worn. */
  wornCollectibles: string[];
};

/**
 * The worn wearables that are collectibles: an on-chain collection item, without the token id a
 * worn copy carries, once each. The base avatar's own parts are not collectibles.
 */
export function wornCollectibleUrns(wearables: readonly string[] | undefined): string[] {
  const urns = new Set<string>();
  for (const worn of wearables ?? []) {
    const parts = worn.trim().toLowerCase().split(":");
    if (parts[0] !== "urn" || parts[1] !== "decentraland") continue;
    if (parts[2] !== "matic" && parts[2] !== "ethereum") continue;
    // Third-party collections are not in the marketplace catalogue.
    if ((parts[3] !== "collections-v1" && parts[3] !== "collections-v2") || !parts[4] || !parts[5]) continue;
    urns.add(parts.slice(0, 6).join(":"));
  }
  return [...urns];
}


const INFO_FIELDS: { src: keyof Avatar; key: string; label: string; icon: string }[] = [
  { src: "country", key: "country", label: "Country", icon: "globe" },
  { src: "language", key: "language", label: "Language", icon: "translate" },
  { src: "pronouns", key: "pronouns", label: "Pronouns", icon: "pronouns" },
  { src: "relationshipStatus", key: "relationship_status", label: "Relationship status", icon: "heart" },
  { src: "gender", key: "gender", label: "Gender", icon: "gender" },
  { src: "profession", key: "profession", label: "Profession", icon: "games" },
  { src: "realName", key: "real_name", label: "Real name", icon: "at" },
  { src: "hobbies", key: "favorite_hobby", label: "Favorite hobby", icon: "heart" },
];

export function emptyProfile(address: string): ProfileVM {
  const addr = normalizeAddress(address);
  return {
    address: addr,
    name: addr,
    hasClaimedName: false,
    // The same derived color the page showed before the profile loaded, from the address alone.
    nameColor: getAvatarBackgroundColor(getDisplayName(addr, false, addr)),
    bodyUrl: "",
    mutualCount: 0,
    bio: "",
    accountUrl: addr ? siteUrl("/shop") : "",
    info: [],
    links: [],
    equipped: [],
    wornCollectibles: [],
  };
}

/** The site name a link points to, for a link saved without a title. */
function linkSite(url: string): string {
  const host = new URL(url).hostname.replace(/^www\./, "");
  const first = host.split(".")[0] ?? host;
  return first.charAt(0).toUpperCase() + first.slice(1);
}

/** Only http(s) links reach the page: a profile's links are written by its owner. */
function httpUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function mapProfile(avatar: Avatar, address: string): ProfileVM {
  const addr = normalizeAddress(address) || avatar.ethAddress || address;
  const name = avatar.name || addr;
  // Every Decentraland client colors a name from the display name (the explorer's NameColorHelper),
  // so every tab of a profile shows the same color.
  const nameColor = getAvatarBackgroundColor(getDisplayName(name, avatar.hasClaimedName, addr));

  const info: ProfileInfoField[] = [];
  for (const f of INFO_FIELDS) {
    const value = avatar[f.src];
    if (typeof value === "string" && value.trim()) {
      info.push({ key: f.key, label: f.label, value, icon: f.icon });
    }
  }

  // The one place a link's URL and shown title are decided: untitled links show their site's name.
  const links: ProfileLink[] = (avatar.links ?? []).flatMap((l) => {
    const url = httpUrl(l.url);
    if (!url) return [];
    const title = l.title.trim();
    return [{ title: title && title !== l.url ? title : linkSite(url), url }];
  });

  return {
    address: addr,
    name,
    hasClaimedName: Boolean(avatar.hasClaimedName),
    nameColor,
    avatarUrl: profileFaceUrl(avatar.avatar?.snapshots?.face256),
    bodyUrl: profileSnapshotUrl(avatar.avatar?.snapshots?.body, "body.png"),
    mutualCount: 0,
    bio: avatar.description ?? "",
    accountUrl: siteUrl("/shop"),
    info,
    links,
    equipped: [],
    wornCollectibles: wornCollectibleUrns(avatar.avatar?.wearables),
  };
}
