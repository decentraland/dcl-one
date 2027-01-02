import type { Entity } from '@dcl/sdk/ecs';
import type { AdminTools } from './AdminTools';

// The item's settings, as the script's parameters give them. The panel and the server read them
// here. A scene has one Admin Tools item.

export type AdminConfig = Pick<
  AdminTools,
  'moderationControl' | 'textAnnouncementControl' | 'videoControl' | 'smartItemsControl'
>;

let current: { config: AdminConfig; owner: Entity } | undefined;

/**
 * Sets the scene's settings, and returns whether it did: while an Admin Tools item is in the scene,
 * those of a second one are not taken.
 */
export function setAdminConfig(config: AdminConfig, owner: Entity): boolean {
  if (current && current.owner !== owner) return false;
  current = { config, owner };
  return true;
}

/** Drops the settings that `owner` set, when its Admin Tools item is removed. */
export function clearAdminConfig(owner: Entity) {
  if (current?.owner === owner) current = undefined;
}

export function getAdminConfig(): AdminConfig {
  if (!current) throw new Error('[admin-tools] no settings: the item did not start');
  return current.config;
}
