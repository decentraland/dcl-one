// What an offer on an Estate, or its listing, is for: the parcels its page shows as the dialog opens. The registry and the
// Marketplace take it only with the fingerprint of the Estate's parcels, so it is read together with them and goes with what
// is signed. Any other asset needs neither.
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import { rpcReader } from "@dcl/one-ui/apps/shop/land/evm";
import { peekShopQuery } from "@shop/discovery/queryCache";
import { landData } from "@shop/land/api";
import { landCategoryOf } from "@shop/land/contracts";
import { readEstateAsShown } from "@shop/land/estate";
import { sitesShopClient as shopClient } from "@/data/lib/auth/shop-client";

type Parcels = readonly { x: number; y: number }[];

/** The parcels of the Estate's page under the dialog, as it shows them; null when it hasn't read them, as by a direct link. */
function parcelsOnPage(contractAddress: string, tokenId: string): Parcels | null {
  const page = peekShopQuery<Parameters<typeof landData>[0] | null>(["land-token", contractAddress.toLowerCase(), tokenId], Infinity);
  const land = page ? landData(page) : null;
  return land?.kind === "estate" ? land.parcels : null;
}

/** The parcels of an Estate, by the index, for a dialog opened before its page read them. */
async function readParcels(contractAddress: string, tokenId: string): Promise<Parcels> {
  const row = (await shopClient().market.nfts({ contractAddress: contractAddress.toLowerCase(), tokenId, first: 1 })).data[0];
  const land = row ? landData(row) : null;
  if (land?.kind !== "estate") throw new Error("This Estate couldn't be read.");
  return land.parcels;
}

/**
 * Why the Estate can't go with what is signed. `why` says it alone, and `later` whether to try again in a moment; the
 * message adds that nothing was sent, which a screen that may have sent something before it says its own way.
 */
export class EstateCheckError extends Error {
  override name = "EstateCheckError";
  constructor(
    readonly why: string,
    /** The parcels couldn't be read yet: the same press may work in a moment. */
    readonly later = false,
  ) {
    super(`${why} Nothing was sent${later ? "; try again in a moment" : ""}.`);
  }
}

/** Each opening of the dialog keeps the parcels it read to itself. */
let openings = 0;

export type OfferedEstate = {
  /** The offer can go out as far as this goes: it isn't on an Estate, or its parcels are known and there are some. */
  ready: boolean;
  /** An Estate with no parcels, and what to say: the registry doesn't transfer one, so nobody could accept. Null otherwise. */
  empty: string | null;
  /** Reads the parcels again when they couldn't be read; null otherwise. */
  retry: (() => void) | null;
  /** What the dialog says it is for, such as "Estate · 3 parcels". */
  detail: string | undefined;
  /** How many parcels it is for, once they are known. */
  parcels: number | undefined;
  /**
   * The Estate's fingerprint, if it still holds the parcels shown; undefined for another asset. Throws what to say. `tries`: how
   * many times a read that fails is made (1 by default); parcels that changed are never read again.
   */
  fingerprint(opts?: { tries?: number }): Promise<`0x${string}` | undefined>;
};

/** `on`: whether an offer can be made here at all; nothing is read otherwise. `what`: what the dialog does with the land. */
export function useOfferedEstate(target: { contractAddress: string; chainId: number; tokenId?: string }, on: boolean, what = "make an offer for"): OfferedEstate {
  const { contractAddress, chainId, tokenId } = target;
  const estate = tokenId !== undefined && landCategoryOf(contractAddress)?.category === "estate";
  // The parcels the buyer saw as the dialog opened, and no others: they are never read again while it is open.
  const [onPage] = useState(() => (estate ? parcelsOnPage(contractAddress, tokenId) : null));
  const [opening] = useState(() => ++openings);
  const parcels = useQuery({
    queryKey: ["offer-estate", contractAddress, tokenId, opening],
    queryFn: () => readParcels(contractAddress, tokenId!),
    enabled: estate && on,
    initialData: onPage ?? undefined,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const closed = useRef<AbortController | null>(null);
  useEffect(() => {
    const stop = new AbortController();
    closed.current = stop;
    return () => stop.abort();
  }, []);
  const shown = parcels.data;
  const empty = estate && shown?.length === 0 ? `This Estate has no parcels, so there is no land to ${what}.` : null;
  return {
    ready: !estate || (shown !== undefined && empty === null),
    empty,
    retry: estate && parcels.isError ? () => void parcels.refetch() : null,
    detail: estate && shown ? `Estate · ${shown.length} ${shown.length === 1 ? "parcel" : "parcels"}` : undefined,
    parcels: estate ? shown?.length : undefined,
    fingerprint: async ({ tries = 1 } = {}) => {
      if (!estate) return undefined;
      if (empty) throw new EstateCheckError(empty);
      if (!shown) throw new EstateCheckError("This Estate's parcels are still being read.", true);
      const signal = closed.current!.signal;
      const read = async (left: number): Promise<Awaited<ReturnType<typeof readEstateAsShown>>> =>
        readEstateAsShown(rpcReader(chainId), contractAddress, tokenId, shown, signal).catch((error: unknown) => {
          if (left > 1 && !signal.aborted) return read(left - 1);
          throw error;
        });
      const held = await read(tries).catch(() => {
        throw new EstateCheckError("We couldn't read this Estate's parcels.", true);
      });
      const changed = "This Estate's parcels changed, so it isn't the one this page shows. Reload the page to see it as it is now.";
      if (!held.asShown) throw new EstateCheckError(changed);
      return held.fingerprint;
    },
  };
}
