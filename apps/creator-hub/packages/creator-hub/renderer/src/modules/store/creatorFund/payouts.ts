import type { CreatorFundPlace, Cycle } from '/shared/types/creator-fund';

export type PayoutStatus = 'processing' | 'paid' | 'not_eligible';

/** A place's status; `included` is an unpaid scene of a World whose reward is on another scene. */
export type PlacePayoutStatus = PayoutStatus | 'included';

/** One in-program place of a closed cycle and what it was paid. */
export type PayoutPlace = {
  place: CreatorFundPlace;
  status: PlacePayoutStatus;
  amount_usdc: number | null;
};

/** A place on its own, or the in-program scenes of one World with their joint reward. */
export type PayoutGroup = {
  status: PayoutStatus;
  amount_usdc: number | null;
  places: PayoutPlace[];
};

/** A closed cycle's payout; `amount_usdc` is `null` until a place is paid, `tx_url` the first safe paid link. */
export type CyclePayout = {
  cycle: Cycle;
  status: PayoutStatus;
  amount_usdc: number | null;
  tx_url: string | null;
  places: PayoutPlace[];
};

/** A closed cycle whose places could not be read; it is retried on its own. */
export type UnloadedCycle = { cycle: Cycle; failed: true };

/** One row of the payouts table. */
export type PayoutRow = CyclePayout | UnloadedCycle;

const EXPLORER_HOSTS = new Set(['etherscan.io', 'polygonscan.com']);

const explorerUrl = (url: string | undefined): string | null => {
  if (!url || !URL.canParse(url)) return null;
  const { protocol, hostname, port, username, password, href } = new URL(url);
  const plain = !port && !username && !password;
  return protocol === 'https:' && plain && EXPLORER_HOSTS.has(hostname) ? href : null;
};

/** What the scenes of one World share; `null` in Genesis City. */
const worldKey = (place: CreatorFundPlace) =>
  place.world && place.world_name ? place.world_name.toLowerCase() : null;

const total = (places: PayoutPlace[]): Pick<PayoutGroup, 'status' | 'amount_usdc'> => {
  const statuses = new Set(places.map(entry => entry.status));
  const cents = places.reduce((sum, entry) => sum + Math.round((entry.amount_usdc ?? 0) * 100), 0);
  let status: PayoutStatus = 'not_eligible';
  if (statuses.has('processing')) status = 'processing';
  else if (statuses.has('paid')) status = 'paid';
  return { status, amount_usdc: statuses.has('paid') ? cents / 100 : null };
};

/** The places in their order, with the scenes of one World together where its first one is. */
export function payoutGroups(places: PayoutPlace[]): PayoutGroup[] {
  const groups = new Map<string, PayoutPlace[]>();
  for (const entry of places) {
    const key = worldKey(entry.place) ?? entry.place.id;
    groups.set(key, [...(groups.get(key) ?? []), entry]);
  }
  return [...groups.values()].map(group => ({ ...total(group), places: group }));
}

/**
 * A closed cycle's payout from its place cards: a place is paid once a payment is recorded, and
 * not eligible when the leaderboard, published after every payment, went out without one. A World
 * earns one reward, recorded on one of its scenes, so its other scenes are included in it. The
 * cycle links the first paid transaction that is an https Etherscan or Polygonscan page.
 * @returns `null` when none of the places was in the program.
 */
export function cyclePayout(cycle: Cycle, cards: CreatorFundPlace[]): CyclePayout | null {
  const inProgram = cards.filter(card => card.status === 'in_program');
  if (inProgram.length === 0) return null;
  const paidWorlds = new Set(inProgram.filter(card => card.payout).map(worldKey));
  const placeStatus = (place: CreatorFundPlace): PlacePayoutStatus => {
    if (place.payout) return 'paid';
    const world = worldKey(place);
    if (world && paidWorlds.has(world)) return 'included';
    return cycle.leaderboard_published_at ? 'not_eligible' : 'processing';
  };
  const places = inProgram.map(card => ({
    place: card,
    status: placeStatus(card),
    amount_usdc: card.payout?.amount_usdc ?? null,
  }));
  return {
    cycle,
    ...total(places),
    tx_url: places.map(entry => explorerUrl(entry.place.payout?.tx_url)).find(Boolean) ?? null,
    places,
  };
}
