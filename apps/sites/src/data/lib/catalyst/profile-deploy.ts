// from: auth@e081cc6:src/components/Pages/SetupPage/utils.ts. decentraland/auth is Apache-2.0.
// A new account's first profile: one of the Decentraland peer's default profiles under the chosen name, deployed by
// the account's own session, and never over a named profile.

import type { AuthIdentity } from "../auth/types";
import { profileState } from "./social/profile";
import { catalystBase } from "./client";
import { buildEntity, deployEntity, signEntityId } from "./entity";

export type BodyType = "A" | "B";

/** The username rule the setup enforces: letters and digits, at most 15. */
export const MAX_NAME_LENGTH = 15;
export const NAME_RE = /^[a-zA-Z0-9]+$/;

const READ_TIMEOUT_MS = 10_000;
const DEPLOY_TIMEOUT_MS = 30_000;

/**
 * A random default profile for the body type. The peer's defaults 1-80 are BaseFemale and 81-160 BaseMale; body
 * type A shows the man icon, so it takes the male range.
 */
export function randomDefaultProfile(bodyType: BodyType, random: () => number = Math.random): string {
  const n = Math.floor(random() * 80) + (bodyType === "A" ? 81 : 1);
  return `default${n}`;
}

/** What the setup reads of a default profile's first avatar; the rest of it is carried over as it is. */
type DefaultAvatar = { avatar: { bodyShape: string; wearables: string[]; snapshots?: unknown } };
type DefaultEntity = { metadata: { avatars: DefaultAvatar[] } };

/** The avatar the setup deploys: the default's, with these fields set. */
export type ProfileAvatar = {
  name: string;
  ethAddress: string;
  userId: string;
  version: 1;
  tutorialStep: 0;
  hasClaimedName: false;
  hasConnectedWeb3: true;
  avatar: { bodyShape: string; wearables: string[]; emotes: [] };
};

function isDefaultEntity(value: unknown): value is DefaultEntity {
  const avatars = (value as { metadata?: { avatars?: unknown } } | null)?.metadata?.avatars;
  const body = Array.isArray(avatars) ? (avatars[0] as { avatar?: unknown } | undefined)?.avatar : undefined;
  if (typeof body !== "object" || body === null) return false;
  const { bodyShape, wearables } = body as { bodyShape?: unknown; wearables?: unknown };
  return typeof bodyShape === "string" && Array.isArray(wearables) && wearables.every((w) => typeof w === "string");
}

const mapLegacyIdToUrn = (urn: string) => urn.replace("dcl://base-avatars/", "urn:decentraland:off-chain:base-avatars:");

/** The default's avatar made the account's: its name and address, base-avatar ids as URNs, no emotes or snapshots. */
export function profileAvatarFrom(defaultEntity: DefaultEntity, name: string, address: string): ProfileAvatar {
  const source = defaultEntity.metadata.avatars[0];
  if (!source) throw new Error("The default profile has no avatar.");
  const { snapshots: _snapshots, ...body } = source.avatar;
  return {
    ...source,
    name,
    ethAddress: address,
    userId: address,
    version: 1,
    tutorialStep: 0,
    hasClaimedName: false,
    hasConnectedWeb3: true,
    avatar: { ...body, bodyShape: mapLegacyIdToUrn(body.bodyShape), wearables: body.wearables.map(mapLegacyIdToUrn), emotes: [] },
  };
}

/** The account already has a named profile: nothing was deployed over it. */
export class ProfileExistsError extends Error {
  constructor() {
    super("This account already has a profile.");
    this.name = "ProfileExistsError";
  }
}

/**
 * The deployment was sent but its answer never came (a network failure, an abort or the deadline), or came as a 5xx,
 * which a gateway in front of the node may answer after the node committed: it may have landed.
 */
export class DeployAnswerLostError extends Error {
  constructor(cause: unknown) {
    super("The profile may not have been saved: its answer did not arrive. Please try again.", { cause });
    this.name = "DeployAnswerLostError";
  }
}

/** One of the Decentraland peer's default profiles, which upstream reads there and this node may not hold. */
async function readDefault(daoPeer: string, defaultProfile: string, fetchImpl: typeof fetch = fetch): Promise<unknown> {
  const response = await fetchImpl(`${daoPeer}/content/entities/active`, {
    method: "POST",
    headers: { accept: "application/json", "content-type": "application/json" },
    body: JSON.stringify({ pointers: [defaultProfile] }),
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`The default profile ${defaultProfile} could not be read (${response.status}).`);
  const found: unknown = await response.json();
  return Array.isArray(found) ? found[0] : undefined;
}

/**
 * Deploys `defaultProfile`, read from the Decentraland peer `daoPeer`, under `name` as the session's account's
 * profile, on this site's node. The account's profile is read first (`profileState`): a named one, or no answer,
 * deploys nothing. A deployment sent whose answer is lost, or is a 5xx, throws `DeployAnswerLostError`.
 */
export async function deployProfileFromDefault(opts: {
  identity: AuthIdentity;
  defaultProfile: string;
  name: string;
  /** The Decentraland peer of this node's network, or null when it is not known. */
  daoPeer: string | null;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): Promise<string> {
  const { fetchImpl, daoPeer } = opts;
  const address = opts.identity.signer.toLowerCase();

  // A named profile, here or on the Decentraland peer, is never replaced, and an unread one counts as named.
  const state = await profileState(address, { fetchImpl, daoPeer });
  if (state === "complete") throw new ProfileExistsError();
  if (state === "unknown" || !daoPeer) throw new Error("Could not check this account's profile, so nothing was saved.");

  const defaultEntity = await readDefault(daoPeer, opts.defaultProfile, fetchImpl);
  if (defaultEntity === undefined) throw new Error(`The default profile ${opts.defaultProfile} was not found.`);
  if (!isDefaultEntity(defaultEntity)) throw new Error(`The default profile ${opts.defaultProfile} has no usable avatar.`);

  const avatar = profileAvatarFrom(defaultEntity, opts.name, address);
  const built = await buildEntity({
    type: "profile",
    pointers: [address],
    files: new Map(),
    metadata: { avatars: [avatar] },
    timestamp: (opts.now ?? Date.now)(),
  });
  const authChain = await signEntityId(opts.identity, built.entityId);
  // Whether the deployment went out and whether the node answered it, to tell a lost answer from a refusal. A 5xx is
  // no answer: a gateway may time out after the node committed. A 4xx is the node's refusal.
  let sent = false;
  let answered = false;
  const send = fetchImpl ?? fetch;
  try {
    await deployEntity({
      contentUrl: `${catalystBase()}/content`,
      built,
      authChain,
      fetchImpl: async (input, init) => {
        sent = true;
        const response = await send(input, init);
        answered = response.status < 500;
        return response;
      },
      signal: AbortSignal.timeout(DEPLOY_TIMEOUT_MS),
    });
  } catch (err) {
    if (sent && !answered) throw new DeployAnswerLostError(err);
    throw err;
  }
  return built.entityId;
}
