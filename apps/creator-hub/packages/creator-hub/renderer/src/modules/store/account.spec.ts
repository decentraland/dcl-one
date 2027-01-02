import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthServerProvider } from '/@/lib/auth';
import { LandType, RoleType, type Authorization, type Land } from '/@/lib/land';
import type * as ManagementUtils from '/@/modules/store/management/utils';
import { createTestStore } from '../../../tests/utils/testStore';
import { accountChanged, isSignedInAccount } from './account';
import { fetchContributableNames, fetchDCLNames, fetchENS, fetchENSList } from './ens';
import { fetchLandList } from './land';
import {
  fetchAccountHoldings,
  fetchAllManagedProjectsData,
  fetchEmptyWorlds,
  fetchLandProjects,
  fetchStorageStats,
  fetchStreamOnlyWorlds,
  fetchWorlds,
} from './management';
import { fetchPlaces } from './places';

const PREVIOUS_ACCOUNT = '0x00000000000000000000000000000000000000a1';
const NEXT_ACCOUNT = '0x00000000000000000000000000000000000000b2';

const previousAccountLand: Land = {
  id: '96,15',
  tokenId: '1',
  type: LandType.PARCEL,
  roles: [RoleType.OWNER],
  role: RoleType.OWNER,
  x: 96,
  y: 15,
  name: 'Previous Land',
  description: null,
  owner: PREVIOUS_ACCOUNT,
  operators: [],
  updateOperator: null,
};

const landAnswers: Array<(answer: [Land[], Authorization[]]) => void> = [];

vi.mock('/@/lib/auth', () => ({ AuthServerProvider: { getAccount: vi.fn() } }));

vi.mock('/@/lib/land', async importOriginal => ({
  ...((await importOriginal()) as object),
  Lands: class {
    fetchLand = () => new Promise(resolve => landAnswers.push(resolve));
    fetchLandPublishedScenes = async () => [];
    getContentSrcUrl = (hash: string) => hash;
  },
  Rentals: class {
    fetchRentalTokenIds = async () => ({ tenantRentals: [], lessorRentals: [] });
  },
}));

vi.mock('/@/modules/store/management/utils', async importOriginal => ({
  ...(await importOriginal<typeof ManagementUtils>()),
  fetchDeployedWorlds: vi.fn(async () => []),
}));

describe('when the account changes while the previous account LAND list is in flight', () => {
  let store: ReturnType<typeof createTestStore>;

  beforeEach(async () => {
    landAnswers.length = 0;
    vi.mocked(AuthServerProvider.getAccount).mockReturnValue(PREVIOUS_ACCOUNT);
    store = createTestStore();

    const landProjects = store.dispatch(fetchLandProjects());
    const places = store.dispatch(fetchPlaces());
    await vi.waitFor(() => expect(landAnswers).toHaveLength(2));

    store.dispatch(accountChanged());
    landAnswers.forEach(answer => answer([[previousAccountLand], []]));
    await Promise.all([landProjects, places]);
  });

  it('should keep the late answer out of the LAND list', () => {
    expect(store.getState().land.data).toEqual([]);
  });

  it('should keep the late answer out of the Manage LANDS list', () => {
    expect(store.getState().management.lands.projects).toEqual([]);
  });

  it('should keep the late answer out of the places', () => {
    expect(store.getState().places.places).toEqual([]);
  });
});

describe('isSignedInAccount', () => {
  describe('when the address is the signed-in account written in another letter case', () => {
    beforeEach(() => {
      vi.mocked(AuthServerProvider.getAccount).mockReturnValue(PREVIOUS_ACCOUNT);
    });

    it('should be true', () => {
      expect(isSignedInAccount({ address: PREVIOUS_ACCOUNT.toUpperCase() })).toBe(true);
    });
  });

  describe('when the address is another account', () => {
    beforeEach(() => {
      vi.mocked(AuthServerProvider.getAccount).mockReturnValue(NEXT_ACCOUNT);
    });

    it('should be false', () => {
      expect(isSignedInAccount({ address: PREVIOUS_ACCOUNT })).toBe(false);
    });
  });

  describe('when nobody is signed in', () => {
    beforeEach(() => {
      vi.mocked(AuthServerProvider.getAccount).mockReturnValue(null);
    });

    it('should be false', () => {
      expect(isSignedInAccount({ address: PREVIOUS_ACCOUNT })).toBe(false);
    });
  });
});

describe.each(
  [
    fetchENSList,
    fetchDCLNames,
    fetchENS,
    fetchContributableNames,
    fetchLandList,
    fetchAllManagedProjectsData,
    fetchWorlds,
    fetchEmptyWorlds,
    fetchStreamOnlyWorlds,
    fetchStorageStats,
    fetchAccountHoldings,
  ].map(thunk => [thunk.typePrefix, thunk] as const),
)('when %s is dispatched for an account that is no longer signed in', (_, thunk) => {
  let result: { meta: { condition?: boolean } };

  beforeEach(async () => {
    vi.mocked(AuthServerProvider.getAccount).mockReturnValue(NEXT_ACCOUNT);
    result = await createTestStore().dispatch(thunk({ address: PREVIOUS_ACCOUNT }));
  });

  it('should skip it before it sends anything', () => {
    expect(result.meta.condition).toBe(true);
  });
});
