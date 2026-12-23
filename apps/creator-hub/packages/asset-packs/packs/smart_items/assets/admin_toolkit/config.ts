import type { Entity } from '@dcl/sdk/ecs';
import type { AdminTools } from './AdminTools';

// The item's settings, as the script's parameters give them. The panel and the server read them
// here. A scene has one Admin Tools item.

export type AdminConfig = Pick<
  AdminTools,
  | 'adminPermissions'
  | 'authorizedAdminUsers'
  | 'moderationControl'
  | 'textAnnouncementControl'
  | 'videoControl'
  | 'smartItemsControl'
>;

let current: { config: AdminConfig; owner: Entity } | undefined;

export function setAdminConfig(config: AdminConfig, owner: Entity) {
  current = { config, owner };
}

/** Drops the settings that `owner` set, when its Admin Tools item is removed. */
export function clearAdminConfig(owner: Entity) {
  if (current?.owner === owner) current = undefined;
}

export function getAdminConfig(): AdminConfig {
  if (!current) throw new Error('[admin-tools] no settings: the item did not start');
  return current.config;
}
