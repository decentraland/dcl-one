import { z } from "zod";
import type { AuthIdentity } from "../auth/types";
import { isIdentityExpired } from "../auth/expiry";
import { getIdentity } from "../auth/session";
import { catalystBase, postPublicJSON } from "./client";
import { buildEntity, deployEntity, signEntityId } from "./deployment";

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
  metadata: z.object({
    avatars: z.tuple([z.object({
      name: z.string().optional(),
      version: z.number().optional(),
      avatar: z.unknown().optional(),
    }).passthrough()]),
  }).passthrough(),
});

type Profile = z.infer<typeof profile>;
export type Starter = { body: string; image: string; avatar: z.infer<typeof appearance> };

async function active(pointers: string[], signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(8000);
  const raw = await postPublicJSON("/content/entities/active", { pointers }, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  return z.array(profile).parse(raw);
}

// Only a successful empty result authorizes a new profile. An unnamed profile
// can be completed without replacing its appearance or other metadata.
export async function readProfile(signer: string, signal?: AbortSignal) {
  const pointer = signer.toLowerCase();
  const rows = await active([pointer], signal);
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
  const built = await buildEntity({
    type: "profile", pointers: [pointer], files: new Map(), timestamp,
    metadata: { ...current?.metadata, avatars: [player] },
  });
  const authChain = await signEntityId(identity, built.entityId);
  const session = getIdentity();
  if (isIdentityExpired(identity) || session?.ephemeral.address !== identity.ephemeral.address || session.signer !== identity.signer) {
    throw new Error("Session changed");
  }
  await deployEntity({
    contentUrl: catalystBase() + "/content", built, authChain,
    fetchImpl: (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15000) }),
  });
  if (!hasName(await readProfile(pointer))) throw new Error("Profile not confirmed");
}
