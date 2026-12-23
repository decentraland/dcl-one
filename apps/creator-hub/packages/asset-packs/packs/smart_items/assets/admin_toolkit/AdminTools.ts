import { engine, EntityState } from '@dcl/sdk/ecs';
import type { Entity } from '@dcl/sdk/ecs';
import { ReactEcsRenderer } from '@dcl/sdk/react-ecs';
import players from '@dcl/sdk/players';
import { isServer } from '~system/EngineApi';
import { clearAdminConfig, setAdminConfig } from './config';
import { mountPanel } from './mount';
import { startServer } from './server';

export class AdminTools {
  private stop: (() => void) | undefined;

  /**
   * Adds an in-world admin panel to the scene. Admin users can play videos and streams,
   * trigger other smart items' actions, moderate players, and send scene-wide text
   * announcements. People with publish permissions are admins automatically; you can add
   * more after publishing.
   *
   * Every field below configures one section of the panel. The whole UI is plain
   * `@dcl/react-ecs`, in the files next to this one, so you can read and extend it.
   *
   * @param adminPermissions - Who is allowed to open the admin panel.
   * @param authorizedAdminUsers - Which groups (you, scene owners, an allow-list) count as admins.
   * @param moderationControl - Kick players and manage the admin allow-list.
   * @param textAnnouncementControl - Scene-wide text announcements.
   * @param videoControl - Video and stream screens the admin can control.
   * @param smartItemsControl - Other smart items whose actions the admin can trigger.
   *
   * The `@components`, `@actionsOf` and `@format` tags on the fields below only shape the
   * editor's pickers (which entities a list offers, which actions, an address field).
   */
  constructor(
    public src: string, // DO NOT REMOVE
    public entity: Entity, // DO NOT REMOVE
    public adminPermissions: 'PUBLIC' | 'PRIVATE' = 'PUBLIC',
    public authorizedAdminUsers: {
      me: boolean;
      sceneOwners: boolean;
      allowList: boolean;
      /** @format wallet */
      adminAllowList: string[];
    } = { me: true, sceneOwners: true, allowList: true, adminAllowList: [] },
    public moderationControl: {
      isEnabled: boolean;
      kickCoordinates: { x: number; y: number; z: number };
      allowNonOwnersManageAdminAllowList: boolean;
    } = {
      isEnabled: true,
      kickCoordinates: { x: 0, y: 0, z: 0 },
      allowNonOwnersManageAdminAllowList: false,
    },
    public textAnnouncementControl: {
      isEnabled: boolean;
      playSoundOnEachAnnouncement: boolean;
      showAuthorOnEachAnnouncement: boolean;
    } = { isEnabled: true, playSoundOnEachAnnouncement: true, showAuthorOnEachAnnouncement: true },
    public videoControl: {
      isEnabled: boolean;
      disableVideoPlayersSound: boolean;
      showAuthorOnVideoPlayers: boolean;
      linkAllVideoPlayers: boolean;
      videoPlayers: Array<{
        /** @components asset-packs::VideoScreen */
        entity: Entity;
        customName: string;
      }>;
    } = {
      isEnabled: true,
      disableVideoPlayersSound: false,
      showAuthorOnVideoPlayers: true,
      linkAllVideoPlayers: false,
      videoPlayers: [],
    },
    public smartItemsControl: {
      isEnabled: boolean;
      linkAllSmartItems: boolean;
      smartItems: Array<{
        /** @components asset-packs::Actions */
        entity: Entity;
        customName: string;
        /** @actionsOf entity */
        defaultAction: string;
      }>;
    } = { isEnabled: true, linkAllSmartItems: false, smartItems: [] },
  ) {}

  start() {
    // The panel, the players' scenes and the server all read the settings from here.
    //
    // This smart item's composite keeps an `asset-packs::Placeholder`. It makes the scene one whose
    // smart items `@dcl/sdk-commands` starts, and the smart items tab plays their actions.
    setAdminConfig(this, this.entity);

    // The scene's multiplayer server runs this same script. There it checks and shares what the
    // admins change (server.ts); for a player it draws the panel and follows the server (mount.ts).
    const run = (onServer: boolean) => {
      // The item may have been removed while the role check was in flight.
      if (this.isRemoved()) return;
      this.stop = onServer
        ? startServer(engine, players)
        : mountPanel(engine, ReactEcsRenderer, players);
    };
    isServer({}).then(
      role => run(role.isServer),
      () => run(false),
    );

    engine.addSystem(this.teardownWhenRemoved);
  }

  private teardownWhenRemoved = () => {
    if (!this.isRemoved()) return;
    engine.removeSystem(this.teardownWhenRemoved);
    this.stop?.();
    this.stop = undefined;
    clearAdminConfig(this.entity);
  };

  // A removed entity reads `Unknown`, not `Removed`, until the tick that removed it is flushed, so
  // test for "no longer in use". Scene entities always load as `UsedEntity`.
  private isRemoved() {
    return engine.getEntityState(this.entity) !== EntityState.UsedEntity;
  }
}
