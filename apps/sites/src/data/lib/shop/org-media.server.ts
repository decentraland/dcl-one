import { z } from "zod";
import { landNetwork, landTokenId } from "@shop/land/contracts";
import { CHAIN } from "@shop/model/chain";
import { ttlMemo } from "../ttl-memo";
import { orgAddress, orgId, type OrgRow, type OrgResult, type OrgRequest } from "./org-catalog";
import { readOrgCatalog } from "./org-catalog.server";
import { collectibleUrn, mannequin, ORG_MEDIA, previewBase } from "./org-mannequin";
import { boundedBytes, entitiesJson, listingsJson, PreviewError, previewPolicy, remoteBytes } from "./org-transport.server";

const cid = z.string().regex(/^(?:baf[a-z2-7]{40,100}|Qm[1-9A-HJ-NP-Za-km-z]{44})$/);
const fileName = z.string().min(1).max(512);
const names = z.array(fileName).max(64);
const representation = z.object({
  bodyShapes: names, mainFile: fileName, contents: names,
  overrideHides: names.optional(), overrideReplaces: names.optional(),
});
const item = z.object({
  category: z.string().max(64), representations: z.array(representation).max(8),
  hides: names.optional(), replaces: names.optional(), removesDefaultHiding: names.optional(), loop: z.boolean().optional(),
});
// Only the fields used by the renderer. No profile, URL, script or source-supplied cart data.
const entitySchema = z.object({
  id: cid, type: z.enum(["wearable", "emote"]), pointers: z.tuple([fileName]),
  content: z.array(z.object({ file: fileName, hash: cid })).min(1).max(64),
  metadata: z.object({
    thumbnail: fileName.optional(), description: z.string().max(4096).optional(),
    data: item.optional(), emoteDataADR74: item.optional(),
  }),
});
type Entity = z.output<typeof entitySchema>;

// Direct file URLs must refer to a public offer too. Avoid a second Marketplace
// round trip per thumbnail, with a point lookup on a cold replica or after expiry.
type Detail = Extract<OrgRequest, { op: "item" | "land" }>;
const offer = ttlMemo({
  maxEntries: 256, ttlMs: 15_000,
  ttlMsForValue: (row: OrgRow) => row.tokenId && row.saleEndsAt ? Math.min(15_000, row.saleEndsAt - Date.now()) : 15_000,
  keyOf: (input: Detail, _seed?: OrgRow) => [input.op, input.contractAddress, input.op === "land" ? input.tokenId : input.itemId].join(":"),
  load: async (input: Detail, seed?: OrgRow) => {
    if (seed) return seed;
    const signal = AbortSignal.timeout(6000);
    const page = await readOrgCatalog(input, false, (path) => listingsJson(path, signal));
    if (!page.rows[0]) throw new PreviewError(404);
    return page.rows[0];
  },
});

export async function seedOffers(rows: OrgRow[]) {
  await Promise.all(rows.map((row) => offer(row.itemId !== undefined
    ? { op: "item", contractAddress: row.contractAddress, itemId: row.itemId }
    : { op: "land", contractAddress: row.contractAddress, tokenId: row.tokenId! }, row)));
}

export async function landMedia(path: string, signal: AbortSignal) {
  const [kind, id, y] = path.split("/");
  const registry = landNetwork(CHAIN.ETHEREUM);
  const estate = kind === "estates";
  const tokenId = estate ? id! : landTokenId(Number(id), Number(y));
  if (!orgId.safeParse(tokenId).success) throw new PreviewError(400);
  const row = await offer({ op: "land", contractAddress: estate ? registry.estate : registry.land, tokenId });
  const actual = row.category === "estate" ? `estates/${row.tokenId}` : `parcels/${row.x}/${row.y}`;
  if (actual !== path || !row.saleEndsAt || row.saleEndsAt <= Date.now()) throw new PreviewError(404);
  return mediaResponse(await remoteBytes("map", path + "/map.png", signal), "map.png");
}

async function entities(urns: string[], signal: AbortSignal) {
  const result = new Map<string, Entity>();
  if (!urns.length) return result;
  const raw = z.array(z.unknown()).max(urns.length).parse(await entitiesJson(urns, signal));
  for (const value of raw) {
    const entry = entitySchema.safeParse(value);
    if (!entry.success) continue;
    const urn = entry.data.pointers[0].toLowerCase();
    if (!urns.includes(urn) || result.has(urn)) throw new PreviewError(502);
    result.set(urn, entry.data);
  }
  return result;
}

async function authorized(input: Map<string, Entity>, signal: AbortSignal) {
  const checks = Array.from(input, ([urn, entity]) => ({
    urn, entityId: entity.id, hashes: [...new Set(entity.content.map((entry) => entry.hash))],
  }));
  const allowed = await previewPolicy(checks, signal);
  return new Map([...input].filter((_, i) => allowed[i]));
}

function model(entity: Entity) {
  const data = entity.type === "emote" ? entity.metadata.emoteDataADR74 : entity.metadata.data;
  const rep = data?.representations[0];
  const body = rep?.bodyShapes[0]?.toLowerCase().endsWith(":basefemale") ? "female" : "male";
  const category = entity.type === "wearable" ? data?.category : undefined;
  const avatar = mannequin(body, category);
  return { rep, body: body as "male" | "female", category, avatar };
}

function present(row: OrgRow, entity: Entity, detail: boolean): OrgRow {
  const result: OrgRow = { ...row, entityId: entity.id };
  const base = previewBase(result);
  if (entity.content.some((c) => c.file === entity.metadata.thumbnail)) result.image = base + "/thumbnail";
  if (detail) {
    const { rep, body, category } = model(entity);
    if (rep && entity.content.some((c) => c.file === rep.mainFile)) {
      result.preview = true;
      result.body = body;
      result.wearableCategory = category;
      const sound = entity.content.find((c) => rep.contents.includes(c.file) && /\.ogg$/i.test(c.file));
      if (sound) result.audio = base + "/content/contents/" + sound.hash;
    }
    result.description = entity.metadata.description;
  }
  return result;
}

export async function withOrgMedia(page: OrgResult, detail: boolean, signal: AbortSignal): Promise<OrgResult> {
  const urns = page.rows.map((row) => collectibleUrn(row.contractAddress, row.itemId!));
  const allowed = await authorized(await entities(urns, signal), signal);
  // Seed the short-lived thumbnail manifests in one batch. A cold replica can
  // reconstruct the same manifest by pointer and entity ID without shared state.
  await Promise.all([...allowed].map(([urn, entity]) => manifest(urn, entity.id, false, entity)));
  const rows = page.rows.flatMap((row, index) => {
    const entity = allowed.get(urns[index]!);
    return entity?.type === row.category ? [present(row, entity, detail)] : [];
  });
  return { ...page, rows, partial: page.partial || rows.length < page.rows.length };
}

// Share a short-lived public manifest across one mannequin's parallel downloads. Every file
// still gets a fresh local policy check, including on a warm manifest and across replicas.
const manifest = ttlMemo({
  maxEntries: 128, ttlMs: 15_000,
  keyOf: (urn: string, id: string, avatar: boolean, _seed?: Entity) => JSON.stringify([urn, id, avatar]),
  load: async (urn: string, id: string, avatar: boolean, seed?: Entity) => {
    const signal = AbortSignal.timeout(6000);
    const records = seed ? new Map([[urn, seed]]) : await entities([urn], signal);
    const asset = records.get(urn);
    if (!asset || asset.id !== id) throw new PreviewError(404);
    if (avatar) {
      const stock = model(asset).avatar;
      const pointers = [stock.body, ...stock.wearables].map((p) => p.toLowerCase());
      const clothes = await entities(pointers, signal);
      for (const [key, entity] of clothes) records.set(key, entity);
    }
    return records;
  },
});

export function mediaResponse(bytes: Uint8Array<ArrayBuffer>, file: string, wearable?: Entity) {
  const signature = (magic: number[]) => magic.every((value, index) => bytes[index] === value);
  const response = (type: string) => new Response(bytes, { headers: { "Content-Type": type } });
  if (/\.png$/i.test(file) && signature([137, 80, 78, 71, 13, 10, 26, 10])) return response("image/png");
  if (/\.jpe?g$/i.test(file) && signature([255, 216, 255])) return response("image/jpeg");
  if (/\.ogg$/i.test(file) && signature([79, 103, 103, 83])) return response("audio/ogg");
  if (/\.glb$/i.test(file) && bytes.length > 20 && signature([103, 108, 84, 70])) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const end = view.getUint32(12, true) + 20;
    if (view.getUint32(4, true) !== 2 || view.getUint32(8, true) !== bytes.length || end > bytes.length ||
        view.getUint32(16, true) !== 0x4e4f534a) throw new PreviewError(502);
    // Emote GLBs must stand alone. Wearables may also reference a sibling texture,
    // which the renderer resolves by filename to this same checked entity's hash.
    const doc = JSON.parse(new TextDecoder().decode(bytes.subarray(20, end)));
    for (const buffer of doc.buffers ?? []) if (buffer.uri !== undefined) throw new PreviewError(502);
    for (const image of doc.images ?? []) {
      if (image.uri === undefined) continue;
      const uri = image.uri;
      if (wearable?.type !== "wearable" || typeof uri !== "string" || !/^[\w .-]+\.(?:png|jpe?g)$/i.test(uri) ||
          !wearable.content.some((c) => c.file.split("/").pop()?.toLowerCase() === uri.toLowerCase())) {
        throw new PreviewError(502);
      }
    }
    return response("model/gltf-binary");
  }
  throw new PreviewError(502);
}

export async function collectibleMedia(request: Request, pathname: string, signal: AbortSignal) {
  const [address, itemId, id, ...rest] = pathname.slice(ORG_MEDIA.length + 1).split("/");
  if (!orgAddress.safeParse(address).success || !orgId.safeParse(itemId).success || !cid.safeParse(id).success) throw new PreviewError(400);
  const urn = collectibleUrn(address!.toLowerCase(), itemId!);
  const action = rest.join("/");
  const metadata = action === "content/entities/active";
  const thumb = action === "thumbnail";
  const hash = rest[2];
  if (!metadata && !thumb && !(rest.length === 3 && rest[0] === "content" && rest[1] === "contents" && cid.safeParse(hash).success)) {
    throw new PreviewError(400);
  }
  if (request.method !== (metadata ? "POST" : "GET")) throw new PreviewError(405);
  let selected: string[] = [];
  if (metadata) {
    try {
      const body = JSON.parse(new TextDecoder().decode(await boundedBytes(request, 4096)));
      selected = z.strictObject({ pointers: z.array(fileName).min(1).max(10) }).parse(body).pointers.map((p) => p.toLowerCase());
    } catch { throw new PreviewError(400); }
  }
  const listing = await offer({ op: "item", contractAddress: address!.toLowerCase(), itemId: itemId! });
  const records = await authorized(await manifest(urn, id!, !thumb), signal);
  const asset = records.get(urn);
  if (!asset || asset.type !== listing.category) throw new PreviewError(404);
  if (metadata) {
    if (selected.some((p) => !records.has(p))) throw new PreviewError(404);
    return Response.json(selected.map((p) => records.get(p)));
  }
  const owner = thumb ? asset : [...records.values()].find((e) => e.content.some((c) => c.hash === hash));
  const file = owner?.content.find((c) => thumb ? c.file === asset.metadata.thumbnail : c.hash === hash);
  if (!file || (thumb && !/\.(png|jpe?g)$/i.test(file.file))) throw new PreviewError(404);
  return mediaResponse(await remoteBytes("content", file.hash, signal), file.file, owner);
}
