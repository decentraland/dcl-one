// The LAND an account rents, now and before. A rental is its listing in the rentals service once its tenant took it; the
// tenant of a running one can take another listing of the same LAND, which adds its days to the end of the first
// (Rentals contract, `isExtension`), so both are one rental here.

import type { NftResult } from "@catalyst-api/market/NftResult";
import type { NftsResponseBody } from "@catalyst-api/market/NftsResponseBody";
import type { ShopClient } from "../api/shop";
import { readPages, type PagesOptions } from "../api/pages";
import { fetchRentalListings, unwrapRentalResponse } from "./rentalListings";
import { DAY_MS, type RentalListing } from "./rentalTerms";
import { landData } from "./api";

export type RentedLand = {
  /** The listing it started with. */
  id: string;
  chainId: number;
  contractAddress: string;
  tokenId: string;
  name: string;
  /** Its map, when its LAND still exists. */
  image: string | null;
  /** Epoch ms. */
  startedAt: number;
  endsAt: number;
  days: number;
  /** What the whole rental cost; null when a listing doesn't say. */
  manaWei: bigint | null;
  /** The transaction that rented it (its latest extension); known only while the rental runs. */
  txHash: string | null;
  /** Who can publish on it, lowercased: the tenant, or the wallet they named; known only while the rental runs. */
  operator: string | null;
};

/** Ids per read of names and maps: a LAND's id is up to 121 characters of the URL. */
const IDS_PER_READ = 40;
const MAX_RENTALS = 1000;

const keyOf = (asset: { contractAddress: string; tokenId: string }) => `${asset.contractAddress.toLowerCase()}-${asset.tokenId}`;

function costOf(rental: RentalListing, days: number): bigint | null {
  const period = rental.periods.find((p) => p.minDays <= days && days <= p.maxDays);
  return period ? BigInt(period.pricePerDay) * BigInt(days) : null;
}

type Rental = Omit<RentedLand, "name" | "image" | "txHash" | "operator">;

/** The rentals the listings add up to, an extension joined to the rental it extends. */
export function rentalsOf(listings: readonly RentalListing[]): Rental[] {
  const rentals: Rental[] = [];
  const latest = new Map<string, Rental>();
  const started = listings.filter((l) => l.startedAt && l.rentedDays).sort((a, b) => a.startedAt! - b.startedAt!);
  for (const listing of started) {
    const days = listing.rentedDays!;
    const cost = costOf(listing, days);
    const running = latest.get(keyOf(listing));
    if (running && listing.startedAt! < running.endsAt) {
      running.days += days;
      running.endsAt += days * DAY_MS;
      running.manaWei = running.manaWei === null || cost === null ? null : running.manaWei + cost;
      continue;
    }
    const rental = {
      id: listing.id,
      chainId: listing.chainId,
      contractAddress: listing.contractAddress,
      tokenId: listing.tokenId,
      startedAt: listing.startedAt!,
      endsAt: listing.startedAt! + days * DAY_MS,
      days,
      manaWei: cost,
    };
    rentals.push(rental);
    latest.set(keyOf(listing), rental);
  }
  return rentals;
}

type WalletRentals = { tenantRentals: { id: string; contractAddress: string; tokenId: string; operator: string | null }[] };
type Running = Pick<RentedLand, "txHash" | "operator">;

/** The transaction and the operator of each LAND the account rents now, by LAND; empty when they can't be read: the rentals show without them. */
async function runningRentals(tenant: string, chainId: number, { client, signal }: { client: ShopClient; signal?: AbortSignal }): Promise<Map<string, Running>> {
  try {
    const { tenantRentals } = unwrapRentalResponse<WalletRentals>(await client.rentals.ofWallet<unknown>(tenant.toLowerCase(), { chainId }, { signal }));
    // The id is the transaction's hash and the log's place in it.
    return new Map(tenantRentals.map((r) => [keyOf(r), { txHash: r.id.split(":")[0]!, operator: r.operator?.toLowerCase() ?? null }]));
  } catch (error) {
    if (signal?.aborted) throw error;
    return new Map();
  }
}

/** A parcel nobody named is "Parcel" everywhere; here nothing else tells which one it is. */
function nameOf(result: NftResult): string {
  const data = landData(result);
  return data.kind === "parcel" && result.nft.name === "Parcel" ? `Parcel ${data.x},${data.y}` : result.nft.name;
}

/** What `tenant` rents now, the newest first, and what it rented before, the last to end first. */
export async function fetchRentedLand(
  tenant: string,
  { client, signal, sleep, now = Date.now() }: { client: ShopClient; now?: number } & PagesOptions,
): Promise<{ active: RentedLand[]; ended: RentedLand[] }> {
  const { rows: listings } = await readPages(
    async ({ first, skip }) => {
      const page = await fetchRentalListings({ tenant: tenant.toLowerCase(), status: ["executed", "claimed"], history: true, sortDirection: "desc", limit: first, offset: skip }, { client, signal });
      return { data: page.results, total: page.total };
    },
    MAX_RENTALS,
    { signal, sleep },
  );
  const rentals = rentalsOf(listings);
  if (rentals.length === 0) return { active: [], ended: [] };

  const ids = [...new Set(rentals.map(keyOf))];
  const chunks = Array.from({ length: Math.ceil(ids.length / IDS_PER_READ) }, (_, i) => ids.slice(i * IDS_PER_READ, (i + 1) * IDS_PER_READ));
  const [running, ...pages] = await Promise.all([
    runningRentals(tenant, rentals[0]!.chainId, { client, signal }),
    ...chunks.map((id) => client.market.nfts<NftsResponseBody>({ id, isLand: true, first: IDS_PER_READ }, { signal })),
  ]);
  const land = new Map(pages.flatMap((page) => page.data).map((result) => [keyOf(result.nft), result]));
  const searchText = new Map(listings.map((l) => [keyOf(l), l.category === "parcel" ? `Parcel ${l.searchText}` : l.searchText || "Estate"]));
  const rented = rentals.map((rental): RentedLand => {
    const key = keyOf(rental);
    const result = land.get(key);
    return {
      ...rental,
      name: result ? nameOf(result) : searchText.get(key)!,
      image: result?.nft.image || null,
      ...((rental.endsAt > now && running.get(key)) || { txHash: null, operator: null }),
    };
  });
  return {
    active: rented.filter((r) => r.endsAt > now).sort((a, b) => b.startedAt - a.startedAt),
    ended: rented.filter((r) => r.endsAt <= now).sort((a, b) => b.endsAt - a.endsAt),
  };
}
