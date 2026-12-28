/**
 * What the renderer is given of an item: its data block with the fields the normalized item owns put back, and the
 * content hash of each wearable model file, under which the engine finds the file's spring bone parameters.
 * Isomorphic, pure: the native adapter writes it and inputDigest digests it, so the two cannot drift.
 */
import { contentHash } from "./content-hash.js";
import type { RenderInput } from "../types.js";

export interface RenderedItem {
  /** `data` for a wearable, `emoteDataADR74` for an emote; representations name their files by content key. */
  data: Record<string, unknown>;
  /** Wearable main file -> content hash. Empty for an emote. */
  hashes: Record<string, string>;
}

// what item_render accepts as a hash; a published hash that is not one is left out, as no engine lookup could match it
const HASH = /^[A-Za-z0-9]{1,128}$/;

export async function renderedItem(input: RenderInput): Promise<RenderedItem> {
  const { item } = input;
  const representations = (item.representations ?? []).map((rep) => ({
    bodyShapes: rep.bodyShapes,
    mainFile: rep.mainFile,
    contents: rep.contents,
    overrideHides: rep.overrideHides ?? [],
    overrideReplaces: rep.overrideReplaces ?? []
  }));
  const data: Record<string, unknown> = { ...item.data, category: input.category, representations };
  if (input.itemType === "emote") {
    data.loop = item.loop ?? false;
    return { data, hashes: {} };
  }
  data.hides = item.hides ?? [];
  data.replaces = item.replaces ?? [];
  // the checks read the normalized value (a Builder manifest's default included), so the picture must too
  if (item.removesDefaultHiding) data.removesDefaultHiding = item.removesDefaultHiding;
  else delete data.removesDefaultHiding;
  const hashes = new Map<string, string>();
  for (const { mainFile } of representations) {
    if (hashes.has(mainFile)) continue;
    const published = input.content?.find((entry) => entry.file === mainFile)?.hash;
    const bytes = input.files.get(mainFile);
    const hash = published ?? (bytes ? await contentHash(bytes, 1) : undefined);
    if (hash !== undefined && HASH.test(hash)) hashes.set(mainFile, hash);
  }
  return { data, hashes: Object.fromEntries(hashes) };
}
