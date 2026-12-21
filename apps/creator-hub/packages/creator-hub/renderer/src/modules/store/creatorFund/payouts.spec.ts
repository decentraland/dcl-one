import { describe, expect, it } from 'vitest';

import type { CreatorFundPlace, Cycle } from '/shared/types/creator-fund';

import { cyclePayout, payoutGroups } from './payouts';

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

const scene = (
  id: string,
  payout: [number, string] | null = null,
  world_name = 'example-world.dcl.eth',
): CreatorFundPlace => ({ ...card(id, payout), world: true, world_name });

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
        places: [{ place: card('a'), status: 'processing', amount_usdc: null }],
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
      expect(payout?.places.map(entry => [entry.status, entry.amount_usdc])).toEqual([
        ['paid', 9.1],
        ['not_eligible', null],
        ['paid', 0.2],
      ]);
    });

    it('should link the cycle to its first transaction when its places were paid in several', () => {
      expect(cyclePayout(PUBLISHED, [card('a', [1, TX_A]), card('b', [2, TX_B])])?.tx_url).toBe(
        TX_A,
      );
    });

    it('should mark the cycle not eligible when none of its places was paid', () => {
      expect(cyclePayout(PUBLISHED, [card('a')])?.status).toBe('not_eligible');
    });
  });

  describe('when a transaction link is not an https block explorer page', () => {
    it.each([
      'file:///etc/passwd',
      'http://etherscan.io/tx/0xa',
      'https://etherscan.io.example.com/tx/0xa',
      'javascript:alert(1)',
      'not a url',
    ])('should keep the payment but drop the link %s', url => {
      const payout = cyclePayout(PUBLISHED, [card('a', [5, url])]);
      expect(payout?.places[0]).toMatchObject({ status: 'paid', amount_usdc: 5 });
      expect(payout?.tx_url).toBeNull();
    });

    it.each(['https://user:pass@etherscan.io/tx/0xa', 'https://etherscan.io:8443/tx/0xa'])(
      'should drop the link with credentials or a port %s',
      url => {
        expect(cyclePayout(PUBLISHED, [card('a', [5, url])])?.tx_url).toBeNull();
      },
    );

    it('should pass on the normalized link, not the text the service sent', () => {
      const payout = cyclePayout(PUBLISHED, [card('a', [5, 'https://ETHERSCAN.io:443/tx/0xa'])]);
      expect(payout?.tx_url).toBe(TX_A);
    });

    it('should link the cycle to a safe transaction when another paid place has none', () => {
      const payout = cyclePayout(PUBLISHED, [
        card('b', [2, 'javascript:alert(1)']),
        card('a', [1, TX_A]),
      ]);
      expect(payout?.tx_url).toBe(TX_A);
    });

    it('should keep Etherscan and Polygonscan links', () => {
      const polygon = 'https://polygonscan.com/tx/0xa';
      expect(cyclePayout(PUBLISHED, [card('a', [5, polygon])])?.tx_url).toBe(polygon);
      expect(cyclePayout(PUBLISHED, [card('a', [5, TX_A])])?.tx_url).toBe(TX_A);
    });
  });

  describe('when some places are paid before the leaderboard is published', () => {
    it('should keep the cycle processing while the rest wait', () => {
      const payout = cyclePayout(CYCLE, [card('a', [5, TX_A]), card('b')]);
      expect(payout?.status).toBe('processing');
      expect(payout?.places.map(entry => entry.status)).toEqual(['paid', 'processing']);
    });
  });

  describe('when a place was replaced during the cycle', () => {
    it('should keep it when it was paid, with its amount and transaction', () => {
      const payout = cyclePayout(PUBLISHED, [card('a', [5, TX_A], 'replaced'), card('b')]);
      expect(payout).toMatchObject({ status: 'paid', amount_usdc: 5, tx_url: TX_A });
      expect(payout?.places.map(entry => entry.status)).toEqual(['paid', 'not_eligible']);
    });

    it('should include the other scenes of its World in its reward', () => {
      const payout = cyclePayout(PUBLISHED, [
        { ...scene('a', [5, TX_A]), status: 'replaced' },
        scene('b'),
      ]);
      expect(payout?.places.map(entry => entry.status)).toEqual(['paid', 'included']);
    });
  });

  describe('when a World scene comes without the name of its World', () => {
    it('should keep it apart from other nameless scenes', () => {
      const nameless = (id: string, payout: [number, string] | null = null) => ({
        ...scene(id, payout),
        world_name: null,
      });
      const payout = cyclePayout(PUBLISHED, [nameless('a', [5, TX_A]), nameless('b')]);
      expect(payout?.places.map(entry => entry.status)).toEqual(['paid', 'not_eligible']);
      expect(payoutGroups(payout!.places)).toHaveLength(2);
    });
  });

  describe('when a World has several scenes and its reward is recorded on one', () => {
    it('should include the other scenes in the reward, whatever the case of the World name', () => {
      const payout = cyclePayout(PUBLISHED, [
        scene('a'),
        scene('b', [5, TX_A]),
        scene('c', null, 'Example-World.dcl.eth'),
        scene('d', null, 'other-world.dcl.eth'),
        card('e'),
      ]);
      expect(payout?.places.map(entry => entry.status)).toEqual([
        'included',
        'paid',
        'included',
        'not_eligible',
        'not_eligible',
      ]);
      expect(payout?.amount_usdc).toBe(5);
    });

    it('should mark the cycle paid before the leaderboard is published, with no scene left to wait for', () => {
      expect(cyclePayout(CYCLE, [scene('a', [5, TX_A]), scene('b')])?.status).toBe('paid');
    });
  });

  describe('when a World has several scenes and earned nothing', () => {
    it('should keep its scenes not eligible, or processing until the leaderboard is published', () => {
      const statuses = (cycle: Cycle) =>
        cyclePayout(cycle, [scene('a'), scene('b')])?.places.map(entry => entry.status);
      expect(statuses(PUBLISHED)).toEqual(['not_eligible', 'not_eligible']);
      expect(statuses(CYCLE)).toEqual(['processing', 'processing']);
    });
  });
});

describe('payoutGroups', () => {
  const groups = (cycle: Cycle, cards: CreatorFundPlace[]) =>
    payoutGroups(cyclePayout(cycle, cards)!.places).map(group => [
      group.places.map(entry => entry.place.id).join(''),
      group.status,
      group.amount_usdc,
    ]);

  describe('when the scenes of a World are apart in the list', () => {
    it('should put them together at the first one, with the reward of the World', () => {
      expect(
        groups(PUBLISHED, [
          card('a', [1, TX_A]),
          scene('b'),
          card('c'),
          scene('d', [9.1, TX_A], 'Example-World.dcl.eth'),
          scene('e', null, 'other-world.dcl.eth'),
        ]),
      ).toEqual([
        ['a', 'paid', 1],
        ['bd', 'paid', 9.1],
        ['c', 'not_eligible', null],
        ['e', 'not_eligible', null],
      ]);
    });
  });

  describe('when a place id reads as the name of a World', () => {
    it('should keep the place apart from the World', () => {
      expect(
        groups(PUBLISHED, [card('example-world.dcl.eth'), scene('a'), scene('b')]).map(
          ([ids]) => ids,
        ),
      ).toEqual(['example-world.dcl.eth', 'ab']);
    });
  });

  describe('when the World has no reward', () => {
    it('should give it the status of its scenes and no amount', () => {
      expect(groups(PUBLISHED, [scene('a'), scene('b')])).toEqual([['ab', 'not_eligible', null]]);
      expect(groups(CYCLE, [scene('a'), scene('b')])).toEqual([['ab', 'processing', null]]);
    });
  });
});
