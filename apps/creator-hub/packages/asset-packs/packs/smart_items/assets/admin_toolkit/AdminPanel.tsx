/** @jsx ReactEcs.createElement */
import ReactEcs, { Label, Button as DCLButton, UiEntity } from '@dcl/sdk/react-ecs';
import { Color4 } from '@dcl/sdk/math';
import { isMobile } from '@dcl/sdk/platform';
import type { IEngine } from '@dcl/sdk/ecs';
import type players from '@dcl/sdk/players';
import { TextAnnouncements, TextAnnouncementsControl } from './Announcements';
import { serverStatus, type ServerStatus } from './client';
import { getAdminConfig } from './config';
import { Divider, IconTab, assetUrl } from './controls';
import { isPreview } from './gatekeeper';
import { bannedUsers, isAdmin, sceneAdmins } from './moderation';
import { ModerationControl } from './ModerationControl';
import { TabType, setActiveTab, state, togglePanel } from './panel';
import { SmartItemsControl } from './SmartItemsControl';
import { COLORS, RADIUS, SPACING, TYPE } from './theme';
import { ModalUserList } from './UserListDialog';
import { selectedTrack } from './video';
import { VideoControl } from './VideoControl';
import { SharePresentationModal, SpeakerShowcase } from './VideoDialogs';

// ─────────────────────────────────────────────────────────────────────────────────────────────
// EDITABLE ADMIN PANEL
//
// This is the in-world admin panel's layout. It's plain @dcl/react-ecs and yours to change: add a
// tab, rearrange the header, drop in clickable links, rebrand it. Every tab is drawn by the files
// next to this one:
//   moderation   ModerationControl.tsx, UserListDialog.tsx, moderation.ts
//   video        VideoControl.tsx, VideoDialogs.tsx, video.ts
//   smart items  SmartItemsControl.tsx
//   announcements  Announcements.tsx
//   shared controls (icons, buttons, text field, dialog)  controls.tsx, theme.ts
//   what is open and picked in the panel  panel.ts
//
// What an admin changes is shared by the scene's multiplayer server:
//   server.ts     runs on the server: it checks that an admin sent each change, holds what the
//                 screens show, and tells every player
//   client.ts     runs for every player: it asks the server what to show, and applies it
//   messages.ts   the messages between the two
// `mount.ts` puts the panel on the screen. The item needs an SDK that has the multiplayer server
// (the item's minSdkVersion), and the scene's `scene.json` needs "authoritativeMultiplayer": true.
//
// The only thing it takes from @dcl/asset-packs is `getActionEvents` (smartItems.ts), which plays
// the actions of other smart items.
//
// Example — add a link button in the header (import openExternalUrl from '~system/RestrictedActions'):
//   <DCLButton value="Docs" onMouseDown={() => openExternalUrl({ url: 'https://decentraland.org' })} />
// ─────────────────────────────────────────────────────────────────────────────────────────────

const STATUS_COLORS = {
  pending: COLORS.info,
  error: COLORS.danger,
  success: COLORS.success,
};

/** The panel's word about the scene's server, above every tab. */
function StatusBar({ tone, text, detail }: ServerStatus) {
  return (
    <UiEntity
      uiTransform={{
        width: '100%',
        flexDirection: 'row',
        alignItems: 'center',
        padding: { left: SPACING.xxl, right: SPACING.xxl, top: SPACING.md, bottom: SPACING.md },
      }}
      uiBackground={{ color: COLORS.surface }}
    >
      <UiEntity
        uiTransform={{
          width: 8,
          height: 8,
          borderRadius: 4,
          flexShrink: 0,
          margin: { right: SPACING.md },
        }}
        uiBackground={{ color: STATUS_COLORS[tone] }}
      />
      <UiEntity uiTransform={{ flexDirection: 'column', alignItems: 'flex-start' }}>
        <Label
          value={`<b>${text}</b>`}
          fontSize={TYPE.label}
          color={STATUS_COLORS[tone]}
        />
        {detail && (
          <Label
            value={detail}
            fontSize={TYPE.small}
            color={COLORS.textTertiary}
          />
        )}
      </UiEntity>
    </UiEntity>
  );
}

/** Everything the item draws for a player. `player` is that player. */
export function renderAdminPanel(
  engine: IEngine,
  player: ReturnType<(typeof players)['getPlayer']>,
) {
  const config = getAdminConfig();
  const isPlayerAdmin = isAdmin(player?.userId);
  const status = serverStatus();

  // Desktop: row layout anchored top-right. Mobile: anchored top-left inside the safe zone.
  const outerPosition = isMobile() ? { top: 16, left: 300 } : { top: 120, right: 14 };
  const innerPosition = isMobile() ? { left: 8, top: 2 } : { right: 8 };
  const toggleBtnSize = isMobile() ? 54 : 42;

  return [
    <UiEntity uiTransform={{ positionType: 'absolute', height: '100%', width: '100%' }}>
      {isPlayerAdmin ? (
        <UiEntity
          uiTransform={{
            positionType: 'absolute',
            flexDirection: isMobile() ? 'row-reverse' : 'row',
            position: outerPosition,
          }}
        >
          <UiEntity
            uiTransform={{
              display: state.panelOpen ? 'flex' : 'none',
              width: 400,
              pointerFilter: 'block',
              flexDirection: 'column',
              margin: innerPosition,
              borderRadius: RADIUS.xl,
              borderWidth: 1,
              borderColor: COLORS.divider,
              overflow: 'hidden',
            }}
            uiBackground={{ color: COLORS.panel }}
          >
            <UiEntity
              uiTransform={{
                width: '100%',
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'space-between',
                padding: {
                  left: SPACING.xxl,
                  right: SPACING.xxl,
                  top: SPACING.xl,
                  bottom: SPACING.xl,
                },
                borderColor: COLORS.divider,
              }}
            >
              <Label
                value="<b>Admin tools</b>"
                fontSize={TYPE.header}
                color={COLORS.textPrimary}
              />
              <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center' }}>
                <IconTab
                  name="users"
                  active={state.activeTab === TabType.MODERATION_CONTROL}
                  enabled={config.moderationControl.isEnabled && !isPreview()}
                  onClick={() => setActiveTab(TabType.MODERATION_CONTROL)}
                />
                <IconTab
                  name="tv"
                  active={state.activeTab === TabType.VIDEO_CONTROL}
                  enabled={config.videoControl.isEnabled}
                  onClick={() => setActiveTab(TabType.VIDEO_CONTROL)}
                />
                <IconTab
                  name="bolt"
                  active={state.activeTab === TabType.SMART_ITEMS_CONTROL}
                  enabled={config.smartItemsControl.isEnabled}
                  onClick={() => setActiveTab(TabType.SMART_ITEMS_CONTROL)}
                />
                <IconTab
                  name="message"
                  active={state.activeTab === TabType.TEXT_ANNOUNCEMENT_CONTROL}
                  enabled={config.textAnnouncementControl.isEnabled}
                  onClick={() => setActiveTab(TabType.TEXT_ANNOUNCEMENT_CONTROL)}
                />
              </UiEntity>
            </UiEntity>
            <Divider />
            {status && <StatusBar {...status} />}
            <UiEntity
              uiTransform={{
                width: '100%',
                flexDirection: 'column',
                maxHeight: isMobile() ? '85vh' : undefined,
                overflow: isMobile() ? 'scroll' : 'visible',
              }}
            >
              {state.activeTab === TabType.TEXT_ANNOUNCEMENT_CONTROL ? (
                <TextAnnouncementsControl player={player} />
              ) : null}
              {state.activeTab === TabType.VIDEO_CONTROL ? <VideoControl engine={engine} /> : null}
              {state.activeTab === TabType.SMART_ITEMS_CONTROL ? (
                <SmartItemsControl engine={engine} />
              ) : null}
              {state.activeTab === TabType.MODERATION_CONTROL && (
                <ModerationControl sceneAdmins={sceneAdmins()} />
              )}
            </UiEntity>
          </UiEntity>
          <UiEntity
            uiTransform={{
              display: 'flex',
              height: toggleBtnSize,
              width: toggleBtnSize,
              alignItems: 'center',
              alignContent: 'center',
              justifyContent: 'center',
              pointerFilter: 'block',
            }}
            uiBackground={{
              texture: { src: assetUrl('backgrounds/admin-tool-background.png') },
              textureMode: 'stretch',
              color: Color4.create(1, 1, 1, 1),
            }}
          >
            <DCLButton
              value=""
              uiTransform={{
                height: toggleBtnSize - 2,
                width: toggleBtnSize - 2,
                alignItems: 'center',
                alignContent: 'center',
                justifyContent: 'center',
              }}
              uiBackground={{
                texture: { src: assetUrl('icons/admin-panel-control-button.png') },
                textureMode: 'stretch',
                color: Color4.create(1, 1, 1, 1),
              }}
              onMouseDown={() => togglePanel()}
            />
          </UiEntity>
        </UiEntity>
      ) : null}
      <TextAnnouncements />
    </UiEntity>,
    state.moderationControl.showModalAdminList && (
      <ModalUserList
        users={sceneAdmins()}
        engine={engine}
        type="admin"
      />
    ),
    state.moderationControl.showModalBanList && (
      <ModalUserList
        users={bannedUsers()}
        engine={engine}
        type="ban"
      />
    ),
    isPlayerAdmin && state.videoControl.showcase && (
      <SpeakerShowcase
        participants={state.videoControl.participants}
        activeTrackSid={selectedTrack(engine)}
        onSelectTrack={state.videoControl.showcase.onSelectTrack}
        onSetDefault={state.videoControl.showcase.onSetDefault}
        onClose={state.videoControl.showcase.onClose}
      />
    ),
    isPlayerAdmin && state.videoControl.sharePresentation && (
      <SharePresentationModal onClose={state.videoControl.sharePresentation.onClose} />
    ),
  ];
}
