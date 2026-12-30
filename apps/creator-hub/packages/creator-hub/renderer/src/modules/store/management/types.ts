import type { WorldPermissionName, WorldPermissionType } from '/@/lib/worlds';

export type WorldPermissionsPayload = {
  worldName: string;
  worldPermissionName: WorldPermissionName;
  worldPermissionType: WorldPermissionType;
  options?: {
    secret?: string;
    wallets?: string[];
    communities?: string[];
  };
};

export type AddressPermissionPayload = {
  worldName: string;
  permissionName: WorldPermissionName;
  walletAddress: string;
};

export type ParcelsPermissionPayload = {
  worldName: string;
  permissionName: WorldPermissionName;
  walletAddress: string;
  parcels: string[];
};

export type AccessListPayload = {
  worldName: string;
  wallets: string[];
  communities: string[];
  /** What a notice calls a community that was picked by its name, by id. */
  names?: Record<string, string>;
};

/** The invites that the server refused, and what it said about the first one. */
export type RefusedInvites = { invites: string[]; reason?: string };
