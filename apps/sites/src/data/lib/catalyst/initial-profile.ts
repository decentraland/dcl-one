import { z } from "zod";
import type { AuthIdentity } from "../auth/types";
import { isIdentityExpired } from "../auth/expiry";
import { getIdentity } from "../auth/session";
import { catalystBase, postPublicJSON } from "./client";
import type { AuthLink } from "@web-core/auth/identity";
import { buildEntity, deployEntity, signEntityId, type BuiltEntity } from "./deployment";

export const profileName = /^[a-zA-Z0-9]{1,15}$/;

const appearance = z.object({
  bodyShape: z.string(),
  wearables: z.array(z.string()),
  snapshots: z.unknown().optional(),
}).passthrough();

const profile = z.object({
  id: z.string().min(1),
  type: z.literal("profile"),
  pointers: z.array(z.string()),
  timestamp: z.number().optional(),
  metadata: z.object({
    avatars: z.tuple([z.object({
      name: z.string().optional(),
      version: z.number().optional(),
      avatar: z.unknown().optional(),
    }).passthrough()]),
  }).passthrough(),
});

export type Profile = z.infer<typeof profile>;
export type Starter = { body: string; image: string; avatar: z.infer<typeof appearance> };

async function active(pointers: string[], signal?: AbortSignal, fetchImpl?: typeof fetch) {
  const timeout = AbortSignal.timeout(8000);
  const raw = await postPublicJSON("/content/entities/active", { pointers }, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout, fetchImpl });
  return z.array(profile).parse(raw);
}

// Only a successful empty result authorizes a new profile. An unnamed profile
// can be completed without replacing its appearance or other metadata.
export async function readProfile(signer: string, signal?: AbortSignal, fetchImpl?: typeof fetch) {
  const pointer = signer.toLowerCase();
  const rows = await active([pointer], signal, fetchImpl);
  if (!rows.length) return null;
  if (rows.length !== 1 || !rows[0].pointers.includes(pointer)) throw new Error("Unexpected profile response");
  return rows[0];
}

export function hasName(row: Profile | null) {
  return Boolean(row?.metadata.avatars[0].name?.trim());
}

export async function starterAvatars(signal?: AbortSignal): Promise<Starter[]> {
  const pointers = [1, 2, 3, 4, 5, 6, 100, 101, 102, 103, 104, 105].map(n => "default" + n);
  const rows = await active(pointers, signal);
  const choices: Starter[] = [];
  for (const row of rows) {
    if (!pointers.includes(row.pointers[0])) continue;
    const parsed = appearance.safeParse(row.metadata.avatars[0].avatar);
    if (!parsed.success) continue;
    const avatar = parsed.data;
    const body = avatar.bodyShape.split(":").pop();
    if (body !== "BaseFemale" && body !== "BaseMale") continue;
    choices.push({ body, avatar, image: portrait(row.id) });
  }
  if (!choices.length) throw new Error("No starter avatars");
  return choices;
}

function portrait(id: string) {
  return catalystBase() + "/profile-images/entities/" + encodeURIComponent(id) + "/body.png";
}

export function currentAppearance(row: Profile | null): Starter | null {
  if (!row?.metadata.avatars[0].avatar) return null;
  const avatar = appearance.parse(row.metadata.avatars[0].avatar);
  return { avatar, body: avatar.bodyShape, image: portrait(row.id) };
}

export type SignedProfile = { built: BuiltEntity; authChain: AuthLink[] };

/** The account's profile entity over `metadata`, signed with its session's own key: no wallet is asked. */
export async function signProfile(identity: AuthIdentity, metadata: unknown, timestamp: number): Promise<SignedProfile> {
  const built = await buildEntity({ type: "profile", pointers: [identity.signer.toLowerCase()], files: new Map(), timestamp, metadata });
  return { built, authChain: await signEntityId(identity, built.entityId) };
}

/** Whether `identity` is still the session signed in here, and good for `marginMs` more. */
export function isCurrentSession(identity: AuthIdentity, marginMs = 0) {
  const session = getIdentity();
  return !isIdentityExpired(identity, Date.now() + marginMs) && session?.ephemeral.address === identity.ephemeral.address && session.signer === identity.signer;
}

export async function sendProfile(identity: AuthIdentity, { built, authChain }: SignedProfile) {
  if (!isCurrentSession(identity)) throw new Error("Session changed");
  await deployEntity({
    contentUrl: catalystBase() + "/content", built, authChain,
    fetchImpl: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15000) }),
  });
}

export async function saveInitialProfile(identity: AuthIdentity, previous: Profile | null, starter: Starter, name: string) {
  if (!profileName.test(name)) throw new Error("Invalid profile name");
  const pointer = identity.signer.toLowerCase();
  const timestamp = Date.now();
  const current = await readProfile(pointer);
  if (hasName(current)) return;
  if (previous?.id !== current?.id) throw new Error("Profile changed");
  const old = current?.metadata.avatars[0];
  const avatar = { ...(currentAppearance(current) ?? starter).avatar };
  delete avatar.snapshots;
  avatar.emotes ??= [];
  const player = {
    description: "", tutorialStep: 0, hasClaimedName: false, hasConnectedWeb3: true,
    ...old, name, avatar, ethAddress: pointer, userId: pointer, version: (old?.version ?? 0) + 1,
  };
  const signed = await signProfile(identity, { ...current?.metadata, avatars: [player] }, timestamp);
  await sendProfile(identity, signed);
  if (!hasName(await readProfile(pointer))) throw new Error("Profile not confirmed");
}
