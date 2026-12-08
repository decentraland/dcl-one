import type { CreatorFundPlace, Cycle } from '/shared/types/creator-fund';

export type PayoutStatus = 'processing' | 'paid' | 'not_eligible';

export type PayoutPlace = {
  place: CreatorFundPlace;
  status: PayoutStatus;
  amount_usdc: number | null;
};

export type CyclePayout = {
  cycle: Cycle;
  status: PayoutStatus;
  amount_usdc: number | null;
  tx_url: string | null;
  places: PayoutPlace[];
};

export type UnloadedCycle = { cycle: Cycle; failed: true };

export type PayoutRow = CyclePayout | UnloadedCycle;

const EXPLORER_HOSTS = new Set(['etherscan.io', 'polygonscan.com']);

const explorerUrl = (url: string | undefined): string | null => {
  if (!url || !URL.canParse(url)) return null;
  const { protocol, hostname, port, username, password, href } = new URL(url);
  const plain = !port && !username && !password;
  return protocol === 'https:' && plain && EXPLORER_HOSTS.has(hostname) ? href : null;
};

const placeStatus = (cycle: Cycle, place: CreatorFundPlace): PayoutStatus => {
  if (place.payout) return 'paid';
  return cycle.leaderboard_published_at ? 'not_eligible' : 'processing';
};

export function cyclePayout(cycle: Cycle, cards: CreatorFundPlace[]): CyclePayout | null {
  const places = cards
    .filter(card => card.status === 'in_program')
    .map(card => ({
      place: card,
      status: placeStatus(cycle, card),
      amount_usdc: card.payout?.amount_usdc ?? null,
    }));
  if (places.length === 0) return null;
  const statuses = new Set(places.map(entry => entry.status));
  const cents = places.reduce((sum, entry) => sum + Math.round((entry.amount_usdc ?? 0) * 100), 0);
  let status: PayoutStatus = 'not_eligible';
  if (statuses.has('processing')) status = 'processing';
  else if (statuses.has('paid')) status = 'paid';
  return {
    cycle,
    status,
    amount_usdc: statuses.has('paid') ? cents / 100 : null,
    tx_url: places.map(entry => explorerUrl(entry.place.payout?.tx_url)).find(Boolean) ?? null,
    places,
  };
}
