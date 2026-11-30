import { describe, expect, it } from 'vitest';

import type { CreatorFundPlace, Cycle } from '/shared/types/creator-fund';

import { cyclePayout } from './payouts';

const CYCLE: Cycle = {
  id: 2,
  start_at: '2026-10-16T00:00:00Z',
  end_at: '2026-11-01T00:00:00Z',
  pool_usdc: 10000,
  payout_at: '2026-11-15T00:00:00Z',
  leaderboard_published_at: null,
  status: 'closed',
};
const PUBLISHED: Cycle = { ...CYCLE, leaderboard_published_at: '2026-11-14T00:00:00Z' };

const TX_A = 'https://etherscan.io/tx/0xa';
const TX_B = 'https://etherscan.io/tx/0xb';

const card = (
  id: string,
  payout: [number, string] | null = null,
  status: CreatorFundPlace['status'] = 'in_program',
): CreatorFundPlace => ({
  id,
  title: `Example Place ${id}`,
  image: null,
  world: false,
  world_name: null,
  base_position: '5,7',
  positions: ['5,7'],
  owner: null,
  role: 'owner',
  status,
  reasons: [],
  payout: payout && {
    amount_usdc: payout[0],
    tx_url: payout[1],
    recorded_at: '2026-11-14T00:00:00Z',
  },
});

describe('cyclePayout', () => {
  describe('when no place of the cycle was in the program', () => {
    it('should give no payout', () => {
      expect(cyclePayout(CYCLE, [card('a', null, 'not_eligible')])).toBeNull();
    });
  });

  describe('when the leaderboard is not published and nothing is paid yet', () => {
    it('should mark the cycle and its places as processing', () => {
      const payout = cyclePayout(CYCLE, [card('a'), card('b', null, 'replaced')]);
      expect(payout).toEqual({
        cycle: CYCLE,
        status: 'processing',
        amount_usdc: null,
        tx_url: null,
        places: [{ place: card('a'), status: 'processing', amount_usdc: null, tx_url: null }],
      });
    });
  });

  describe('when the leaderboard is published', () => {
    it('should mark paid places paid and unpaid ones not eligible, summing the paid amounts', () => {
      const payout = cyclePayout(PUBLISHED, [
        card('a', [9.1, TX_A]),
        card('b'),
        card('c', [0.2, TX_A]),
      ]);
      expect(payout?.status).toBe('paid');
      expect(payout?.amount_usdc).toBe(9.3);
      expect(payout?.tx_url).toBe(TX_A);
      expect(payout?.places.map(entry => [entry.status, entry.amount_usdc, entry.tx_url])).toEqual([
        ['paid', 9.1, TX_A],
        ['not_eligible', null, null],
        ['paid', 0.2, TX_A],
      ]);
    });

    it('should leave the cycle without a transaction when its places were paid in several', () => {
      expect(
        cyclePayout(PUBLISHED, [card('a', [1, TX_A]), card('b', [2, TX_B])])?.tx_url,
      ).toBeNull();
    });

    it('should mark the cycle not eligible when none of its places was paid', () => {
      expect(cyclePayout(PUBLISHED, [card('a')])?.status).toBe('not_eligible');
    });
  });

  describe('when some places are paid before the leaderboard is published', () => {
    it('should keep the cycle processing while the rest wait', () => {
      const payout = cyclePayout(CYCLE, [card('a', [5, TX_A]), card('b')]);
      expect(payout?.status).toBe('processing');
      expect(payout?.places.map(entry => entry.status)).toEqual(['paid', 'processing']);
    });
  });
});
