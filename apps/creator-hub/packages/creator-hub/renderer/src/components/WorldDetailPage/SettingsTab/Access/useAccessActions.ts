import { useDispatch } from '#store';
import {
  WorldPermissionName,
  WorldPermissionType,
  type AllowListPermissionSetting,
  type WorldPermissions,
} from '/@/lib/worlds';
import {
  addAddressPermission,
  addToAccessList,
  removeAddressPermission,
  removeFromAccessList,
  updateWorldPermissions,
} from '/@/modules/store/management/slice';

type Access = WorldPermissions['access'] | undefined;

const allowList = (access: Access): AllowListPermissionSetting | null =>
  access?.type === WorldPermissionType.AllowList ? access : null;

/** The World's access writes, each sent at once. An invite is added or removed on its own: the list read here can be old. */
export function useAccessActions(worldName: string, access: Access) {
  const dispatch = useDispatch();
  const list = allowList(access);
  const wallets = list?.wallets ?? [];
  const communities = list?.communities ?? [];

  return {
    changeType: (type: WorldPermissionType) =>
      dispatch(
        updateWorldPermissions({
          worldName,
          worldPermissionName: WorldPermissionName.Access,
          worldPermissionType: type,
        }),
      ).unwrap(),
    setPassword: (secret: string) =>
      dispatch(
        updateWorldPermissions({
          worldName,
          worldPermissionName: WorldPermissionName.Access,
          worldPermissionType: WorldPermissionType.SharedSecret,
          options: { secret },
        }),
      ).unwrap(),
    addWallet: (address: string) => {
      const wallet = address.toLowerCase();
      if (!list || wallets.includes(wallet)) return;
      return dispatch(
        addAddressPermission({
          worldName,
          permissionName: WorldPermissionName.Access,
          walletAddress: wallet,
        }),
      ).unwrap();
    },
    addCommunity: (id: string, name: string) => {
      if (!list || communities.includes(id)) return;
      return dispatch(
        addToAccessList({ worldName, wallets: [], communities: [id], names: { [id]: name } }),
      ).unwrap();
    },
    addCsv: (data: { addresses: string[]; communityIds: string[] }) => {
      if (!list) return;
      const newWallets = data.addresses.filter(wallet => !wallets.includes(wallet));
      const newCommunities = data.communityIds.filter(id => !communities.includes(id));
      if (!newWallets.length && !newCommunities.length) return;
      return dispatch(
        addToAccessList({ worldName, wallets: newWallets, communities: newCommunities }),
      ).unwrap();
    },
    remove: (removed: { wallets: string[]; communities: string[] }) =>
      removed.wallets.length === 1 && !removed.communities.length
        ? dispatch(
            removeAddressPermission({
              worldName,
              permissionName: WorldPermissionName.Access,
              walletAddress: removed.wallets[0],
            }),
          ).unwrap()
        : dispatch(removeFromAccessList({ worldName, ...removed })).unwrap(),
  };
}
