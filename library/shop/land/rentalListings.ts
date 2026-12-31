// from: marketplace@f3956826:webapp/src/modules/rental/{utils,sagas,types,actions}.ts,
// webapp/src/modules/vendor/decentraland/rentals/{api,utils}.ts
// Copyright 2020 Metaverse Holdings Ltd. Licensed under the Apache License, Version 2.0.

import type { ShopClient } from "../api/shop";
import type { RentalListing, RentalStatus } from "./rentalTerms";

type Envelope<T> = { ok?: boolean; data?: T; message?: string; error?: string };

export function unwrapRentalResponse<T>(body: unknown): T {
  const env = body as Envelope<T> | null;
  if (env && typeof env === "object" && "ok" in env) {
    if (env.ok && env.data !== undefined) return env.data;
    throw new Error(env.message ?? env.error ?? "The rentals service refused the request.");
  }
  return body as T;
}

export type RentalListingsQuery = {
  nftIds?: string[];
  lessor?: string;
  tenant?: string;
  tokenId?: string;
  contractAddresses?: string[];
  status?: RentalStatus[];
  category?: "parcel" | "estate";
  rentalDays?: number[];
  sortBy?: string;
  sortDirection?: "asc" | "desc";
  page?: number;
  /** Rows to skip: what the rentals service pages by. */
  offset?: number;
  limit?: number;
  /** Every rental of each LAND, not only its newest. */
  history?: boolean;
};

export async function fetchRentalListings(
  query: RentalListingsQuery,
  { client, signal }: { client: ShopClient; signal?: AbortSignal },
): Promise<{ results: RentalListing[]; total: number }> {
  const body = await client.rentals.listings<unknown>(query, { signal });
  const data = unwrapRentalResponse<{ results?: RentalListing[]; total?: number }>(body);
  return { results: data.results ?? [], total: data.total ?? 0 };
}

/** A LAND in the Rentals contract: its running period, extensions included, or the last one until it is claimed. */
export type WalletRental = {
  /** The hash of the transaction that rented it (its latest extension), and the log's place in it. */
  id: string;
  contractAddress: string;
  tokenId: string;
  tenant: string;
  operator: string | null;
  /** Epoch seconds. */
  startedAt: number;
  endsAt: number;
};

/** The LAND `address` has let, claimed back excluded, and the LAND it rents now, as the chain says. */
export async function fetchWalletRentals(
  address: string,
  chainId: number,
  { client, signal }: { client: ShopClient; signal?: AbortSignal },
): Promise<{ lessorRentals: WalletRental[]; tenantRentals: WalletRental[] }> {
  return unwrapRentalResponse(await client.rentals.ofWallet<unknown>(address.toLowerCase(), { chainId }, { signal }));
}

export async function fetchRentalListingPrices(
  filters: RentalListingsQuery & { minEstateSize?: number; maxEstateSize?: number; minDistanceToPlaza?: number; maxDistanceToPlaza?: number; adjacentToRoad?: boolean },
  { client, signal }: { client: ShopClient; signal?: AbortSignal },
): Promise<Record<string, number>> {
  return unwrapRentalResponse<Record<string, number>>(await client.rentals.prices<unknown>(filters, { signal }));
}
