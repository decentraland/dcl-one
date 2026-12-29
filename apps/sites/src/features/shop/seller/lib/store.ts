// from: shop@94584a5c:app/src/lib/store.ts; marketplace@f3956826:webapp/src/modules/store/{actions,sagas,utils}.ts
// Copyright 2020 Metaverse Holdings Ltd. (marketplace), Apache-2.0.
// A creator's "store": the cover, short description and social links on their storefront, an off-chain
// content entity keyed by the store URN (one per owner). The classic Marketplace account banner reads the
// same entity, so both stay in sync. Reads are the content server's active entity; saving deploys a new
// STORE entity signed by the signed-in account's identity (no gas, no transaction). Only the owner edits
// their own store: the entity's pointer is the owner's URN and the content server checks the signer.

import { buildStoreMetadata, storeFromEntity, storeUrn, type CreatorStore, type StoreDraft, type StoreEntity } from "@shop/market/creatorStore";
import { catalystBase } from "@web-core/catalyst/client";
import type { AuthIdentity } from "@web-core/auth/identity";
import { buildEntity, deployEntity, hashV1, signEntityId } from "@/data/lib/catalyst/deployment";

/** The active store entity; an empty store only when the account has none. Throws when the read fails, so nobody edits an empty store in its place. */
export async function fetchStore(address: string, opts: { base?: string; fetchImpl?: typeof fetch } = {}): Promise<CreatorStore> {
  const peer = catalystBase(opts.base);
  const res = await (opts.fetchImpl ?? fetch)(`${peer}/content/entities/active`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pointers: [storeUrn(address)] }),
  });
  if (!res.ok) throw new Error(`The store could not be read (${res.status})`);
  const entities: unknown = await res.json();
  if (!Array.isArray(entities)) throw new Error("The store could not be read");
  const entity = (entities as StoreEntity[])[0];
  if (entity && !entity.metadata) throw new Error("The store could not be read");
  return storeFromEntity(entity, peer);
}

const templateHashCache = new Map<string, Promise<string>>();

/** Upstream `templateHash`: a bundled cover template's content hash, to re-select it after a reload. */
export function templateHash(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  let cached = templateHashCache.get(url);
  if (!cached) {
    cached = (async () => hashV1(new Uint8Array(await (await fetchImpl(url)).arrayBuffer())))();
    templateHashCache.set(url, cached);
  }
  return cached;
}

export class StoreSaveError extends Error {
  override name = "StoreSaveError";
  constructor(readonly original: unknown) {
    super("We couldn't save your store. Try again.");
  }
}

/**
 * Upstream `saveStore` (marketplace UPDATE_STORE): deploy the store entity, cover bytes included, signed
 * with the account's identity. Refuses an identity for another account: a store is only its owner's.
 */
export async function saveStore(
  address: string,
  draft: StoreDraft,
  identity: AuthIdentity,
  opts: { base?: string; fetchImpl?: typeof fetch; now?: () => number } = {},
): Promise<void> {
  if (identity.signer.toLowerCase() !== address.toLowerCase()) throw new StoreSaveError(new Error("A store can only be edited by its owner"));
  const fetchImpl = opts.fetchImpl ?? fetch;
  try {
    const files = new Map<string, Uint8Array>();
    if (draft.cover && draft.coverName) {
      const cover = await fetchImpl(draft.cover);
      if (!cover.ok) throw new Error(`The cover could not be read (${cover.status})`);
      files.set(draft.coverName, new Uint8Array(await cover.arrayBuffer()));
    }
    const built = await buildEntity({
      type: "store",
      pointers: [storeUrn(address)],
      files,
      metadata: buildStoreMetadata(address, draft),
      timestamp: (opts.now ?? Date.now)(),
    });
    await deployEntity({ contentUrl: `${catalystBase(opts.base)}/content`, built, authChain: await signEntityId(identity, built.entityId), fetchImpl });
  } catch (error) {
    throw new StoreSaveError(error);
  }
}
