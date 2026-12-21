import { queryOptions } from "@tanstack/react-query";
import { z } from "zod";

import { AuthExpiredError, signedFetch } from "../auth/signer";
import type { AuthIdentity } from "../auth/types";
import { worldsContentServerUrl } from "../catalyst/bases";
import { CatalystError, catalystBase, getJSON, postPublicJSON } from "../catalyst/client";
import { downloadBlob } from "../creators/navigation";
import { ETH_ADDRESS_RE } from "../catalyst/format/address";
import { fetchDestinations } from "../catalyst/places/destinations";

export const limit = 20;
export type Target = { realmName: string; parcel: string };
export type Scope = "scene" | "env" | "players";
export type Selection = Target & { scope: Scope; player?: string };
export const address = ETH_ADDRESS_RE;
export const parcel = /^-?\d{1,10},-?\d{1,10}$/;
export const world = /^[^\s/?#\\]+\.eth$/i;

export function locationFor({ realmName, parcel, scope, player }: Selection) {
  return "/storage/" + scope + (player ? "/" + player : "") + "?" +
    new URLSearchParams({ realm: realmName, position: parcel });
}

function paths({ scope, player }: Selection) {
  if (player && !address.test(player)) throw new Error("Invalid player address.");
  if (scope === "scene") return { items: "/values", usage: "/usage/world" };
  if (scope === "env") return { items: "/env", usage: "/usage/env" };
  return player ? { items: "/players/" + player + "/values", usage: "/usage/players/" + player }
    : { items: "/players", usage: null };
}

async function request(id: AuthIdentity, target: Target | null, path: string, init: RequestInit = {}) {
  if (target && (!parcel.test(target.parcel) || (target.realmName !== "main" && !world.test(target.realmName)))) {
    throw new Error("Choose a world or LAND parcel.");
  }
  const response = await signedFetch(id, catalystBase() + "/world-storage" + path, {
    ...init, cache: "no-store", redirect: "error",
    metadata: target ? { realmName: target.realmName, parcel: target.parcel } : {},
  });
  if (!response.ok || init.method === "PUT" || init.method === "DELETE") {
    // PUT may echo the entire value. Never buffer stored data in an error or mutation result.
    await response.body?.cancel().catch(() => {});
  }
  if (!response.ok) {
    const messages: Record<number, string> = {
      401: "Sign in again to continue.",
      403: "Your account cannot perform this action. Check permissions or sign in again.",
      429: "Too many requests. Try again later.",
      413: "The data exceeds the storage limit.",
    };
    throw new CatalystError(messages[response.status] ??
      "Storage request failed (" + response.status + "). Check the scene and try again.", response.url, response.status);
  }
  return response;
}

const pagination = z.object({ total: z.number() });
const usage = z.object({ usedBytes: z.number(), maxTotalSizeBytes: z.number() });
const row = z.object({ key: z.string(), value: z.unknown() });
const strings = z.object({ data: z.array(z.string()), pagination });
const entries = z.object({ data: z.array(row), pagination });
export type Entry = { key: string; value?: unknown };

export const storageKey = (id: AuthIdentity) => ["private", id.signer.toLowerCase(), "storage"] as const;
export function entriesQuery(id: AuthIdentity, selection: Selection, offset: number) {
  return queryOptions({
    queryKey: [...storageKey(id), "entries", selection, offset],
    gcTime: 0, staleTime: 0,
    queryFn: async ({ signal }): Promise<{ rows: Entry[]; total: number }> => {
      const result = await request(id, selection, paths(selection).items + `?limit=${limit}&offset=${offset}`, { signal });
      const body = await result.json();
      if (selection.scope === "env" || (selection.scope === "players" && !selection.player)) {
        const page = strings.parse(body);
        if (selection.scope === "players" && page.data.some(wallet => !address.test(wallet))) {
          throw new Error("Unexpected player address.");
        }
        return { rows: page.data.map(key => ({ key })), total: page.pagination.total };
      }
      const page = entries.parse(body);
      return { rows: page.data, total: page.pagination.total };
    },
  });
}

export function usageQuery(id: AuthIdentity, selection: Selection) {
  const path = paths(selection).usage;
  return queryOptions({
    queryKey: [...storageKey(id), "usage", selection],
    enabled: !!path, gcTime: 0, staleTime: 0,
    queryFn: async ({ signal }) => usage.parse(await (await request(id, selection, path!, { signal })).json()),
  });
}

function itemPath(selection: Selection, key: string) {
  if (!key || key === "." || key === ".." || key.includes("\0") || [...key].length > 255) throw new Error("Enter a valid key of up to 255 characters.");
  if (selection.scope === "players" && !selection.player) throw new Error("Choose a player first.");
  return paths(selection).items + "/" + encodeURIComponent(key);
}

export async function save(id: AuthIdentity, selection: Selection, key: string, text: string) {
  const path = itemPath(selection, key);
  const secret = selection.scope === "env";
  if (!secret) {
    try { JSON.parse(text); } catch { throw new Error("Enter valid JSON. Wrap strings in double quotes."); }
  }
  await request(id, selection, path, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: '{"value":' + (secret ? JSON.stringify(text) : text) + '}',
  });
}

export async function removeKeys(id: AuthIdentity, selection: Selection, keys: string[], signal: AbortSignal) {
  const failed: string[] = [];
  let reason: string | undefined;
  for (const [index, key] of keys.entries()) {
    signal.throwIfAborted();
    try {
      await request(id, selection, itemPath(selection, key), { method: "DELETE", signal });
    } catch (error) {
      signal.throwIfAborted();
      const message = error instanceof Error ? error.message : "Storage request failed.";
      if (error instanceof AuthExpiredError || (error instanceof CatalystError && [401, 429].includes(error.status))) {
        return { failed: failed.concat(keys.slice(index)), reason: message };
      }
      reason ??= message;
      failed.push(key);
    }
  }
  signal.throwIfAborted();
  return { failed, reason };
}

export async function exportData(id: AuthIdentity, target: Target, format: "json" | "csv", signal: AbortSignal) {
  const result = await request(id, target, "/exports?format=" + format, { method: "POST", signal });
  const file = await result.blob();
  signal.throwIfAborted();
  downloadBlob(file, "storage-export." + format);
}

const collaborations = z.object({
  data: z.array(z.object({ worldName: z.string(), baseParcel: z.string(), title: z.string().nullable(), realmKind: z.enum(["world", "genesis"]) })),
  pagination,
});
const worlds = z.object({ worlds: z.array(z.object({ name: z.string() })), total: z.number() });
export type Source = "Worlds" | "My scenes" | "Shared" | "LAND";
type Destination = { title: string; realm: string; position?: string };

const coordinates = z.object({ x: z.string(), y: z.string() });
const parcels = z.array(coordinates);
const estates = z.array(z.object({ id: z.string(), parcels }));
const access = z.object({
  ownerParcels: parcels, updateOperatorParcels: parcels, approvedParcels: parcels, grantorParcels: parcels,
  ownerEstates: estates, updateOperatorEstates: estates, approvedEstates: estates, grantorEstates: estates,
});

// One index snapshot covers direct grants and grants inherited from an estate.
// Storage still checks the actual deployment for every signed request.
export function landLocations(raw: unknown): Destination[] {
  const data = access.parse(raw);
  const rows = new Map<string, Destination>();
  const add = ({ x, y }: z.infer<typeof coordinates>, title: string) => {
    const position = x + "," + y;
    if (parcel.test(position)) rows.set(position, { realm: "main", title, position });
  };
  for (const list of [data.ownerParcels, data.updateOperatorParcels, data.approvedParcels, data.grantorParcels]) {
    for (const entry of list) add(entry, "Parcel");
  }
  for (const list of [data.ownerEstates, data.updateOperatorEstates, data.approvedEstates, data.grantorEstates]) {
    for (const estate of list) for (const entry of estate.parcels) add(entry, "Estate " + estate.id);
  }
  return [...rows.values()];
}

export function directoryQuery(id: AuthIdentity, source: Source, offset: number) {
  return queryOptions({
    queryKey: [...storageKey(id), "directory", source, source === "LAND" ? 0 : offset], gcTime: 0,
    select: (page: { rows: Destination[]; total: number }) => source === "LAND"
      ? { rows: page.rows.slice(offset, offset + limit), total: page.total } : page,
    queryFn: async ({ signal }): Promise<{ rows: Destination[]; total: number }> => {
      if (source === "LAND") {
        const raw = await postPublicJSON("/lambdas/users/" + encodeURIComponent(id.signer) + "/lands-access", {}, { signal });
        const rows = landLocations(raw);
        return { rows, total: rows.length };
      }
      if (source === "Worlds") {
        const page = worlds.parse(await getJSON("/worlds", { base: worldsContentServerUrl(), signal,
          query: { limit, offset, authorized_deployer: id.signer, has_deployed_scenes: true } }));
        return { rows: page.worlds.map(w => ({ title: w.name, realm: w.name })), total: page.total };
      }
      if (source === "My scenes") {
        // Filter before counting and paging. Live activity can reorder rows between page requests.
        const page = await fetchDestinations({
          owner: id.signer, only_places: true, order_by: "created_at", limit, offset,
        }, { signal });
        if (page.received !== page.data.length) throw new Error("Incomplete scene list.");
        const rows = page.data.map(place => {
          if (place.world || !place.base_position || !parcel.test(place.base_position)) {
            throw new Error("Unexpected scene location.");
          }
          return { title: place.title || place.base_position, realm: "main", position: place.base_position };
        });
        return { rows, total: page.total };
      }
      const res = await request(id, null, `/collaborator?limit=${limit}&offset=${offset}`, { signal });
      const page = collaborations.parse(await res.json());
      return { rows: page.data.map(s => ({ title: s.title || s.worldName, position: s.baseParcel,
        realm: s.realmKind === "genesis" ? "main" : s.worldName })), total: page.pagination.total };
    },
  });
}

const scenes = z.object({ total: z.number(), scenes: z.array(z.object({
  parcels: z.array(z.string()),
  entity: z.object({ metadata: z.object({
    scene: z.object({ base: z.string() }).optional(),
    display: z.object({ title: z.string().optional() }).optional(),
  }) }),
})) });

export function scenesQuery(name: string, offset: number) {
  return queryOptions({
    queryKey: ["storage-scenes", name, offset],
    queryFn: async ({ signal }) => {
      const page = scenes.parse(await getJSON("/world/" + encodeURIComponent(name) + "/scenes", {
        base: worldsContentServerUrl(), signal, query: { offset, limit },
      }));
      return { total: page.total, rows: page.scenes.map(({ entity, parcels }) => ({
        realm: name, position: entity.metadata.scene?.base ?? parcels[0],
        title: entity.metadata.display?.title || name,
      })) };
    },
  });
}
