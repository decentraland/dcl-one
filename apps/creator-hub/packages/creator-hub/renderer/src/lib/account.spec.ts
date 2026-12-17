import { afterEach, describe, expect, it, vi } from 'vitest';

import environment from '../config/env/dcl-one.json';

vi.mock('/@/config', () => ({
  config: { get: (key: keyof typeof environment) => environment[key] },
}));

const { Account, getMbsFromAccountHoldings } = await import('./account');

const account = {
  owner: '0x0000000000000000000000000000000000000001',
  ownedLands: 0,
  ownedNames: 1,
  ownedMana: 2000,
  spaceAllowance: 200,
};

describe('World storage allowance', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reads the breakdown from the configured Worlds server in dcl-one', async () => {
    expect(environment.DCL_NAME_STATS_URL).toBe(environment.WORLDS_CONTENT_SERVER_URL);
    const request = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ data: account }) });
    vi.stubGlobal('fetch', request);

    expect(await new Account().fetchAccountHoldings(account.owner)).toEqual(account);
    expect(request).toHaveBeenCalledWith(
      `${environment.DCL_NAME_STATS_URL}/account-holdings/${account.owner}`,
      {
        method: 'POST',
      },
    );
  });

  it('uses the exact allowance when the displayed balance rounds up to 2,000 MANA', () => {
    expect(getMbsFromAccountHoldings({ ...account, spaceAllowance: 100 })).toEqual({
      landMbs: 0,
      nameMbs: 100,
      manaMbs: 0,
    });
  });

  it('separates LAND, NAME and MANA contributions', () => {
    expect(getMbsFromAccountHoldings({ ...account, ownedLands: 3, spaceAllowance: 500 })).toEqual({
      landMbs: 300,
      nameMbs: 100,
      manaMbs: 100,
    });
  });
});
