/** @jsx ReactEcs.createElement */
import ReactEcs, { Input, Label, UiEntity } from '@dcl/sdk/react-ecs';
import type { IEngine } from '@dcl/sdk/ecs';
import type { IPlayersHelper } from '@dcl/asset-packs/dist/definitions';
import { getComponents } from '@dcl/asset-packs/dist/definitions';
import {
  COLORS,
  RADIUS,
  SPACING,
  TYPE,
  state,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/panel-api';
import {
  clearAnnouncements,
  setAnnouncementText,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/actions';
import { getAdminMessageBus } from '@dcl/asset-packs/dist/admin-toolkit-ui/admin-message-bus';
import { ActionLink, PillButton, assetUrl } from './controls';

// Text announcements: the admin panel's tab that writes one, and the card that shows it to every
// player. The admin message bus of @dcl/asset-packs sends it to everyone.

/** An announcement has 90 characters at most. */
const ANNOUNCEMENT_MAX = 90;

type Player = ReturnType<IPlayersHelper['getPlayer']> | undefined;

function share(text: string | undefined, player: Player) {
  if (!text) return;
  const author = player?.name;
  getAdminMessageBus().emitSetAnnouncement(
    text.slice(0, ANNOUNCEMENT_MAX),
    author,
    `${Date.now()}-${author}`,
  );
  setAnnouncementText('');
}

function clearAll() {
  getAdminMessageBus().emitClearAnnouncement();
  clearAnnouncements();
  setAnnouncementText('');
}

export function TextAnnouncementsControl({ player }: { player: Player }) {
  // Bumping this key mounts the Input again, so it empties when the draft is cleared.
  const [clearNonce, setClearNonce] = ReactEcs.useState(0);
  const length = state.textAnnouncementControl.text?.length ?? 0;

  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%', padding: SPACING.xxl }}>
      <Label
        value="<b>Text announcements</b>"
        fontSize={TYPE.title}
        color={COLORS.textPrimary}
        uiTransform={{ margin: { bottom: SPACING.xl } }}
      />

      <UiEntity
        uiTransform={{
          width: '100%',
          flexDirection: 'row',
          justifyContent: 'space-between',
          margin: { bottom: SPACING.sm },
        }}
      >
        <Label
          value="Message"
          fontSize={TYPE.label}
          color={COLORS.textSecondary}
        />
        <Label
          value={`${length} / ${ANNOUNCEMENT_MAX}`}
          fontSize={TYPE.label}
          color={COLORS.textSecondary}
        />
      </UiEntity>

      <Input
        key={`announcement-input-${clearNonce}`}
        onSubmit={value => {
          if (!value) return;
          share(value, player);
          setClearNonce(n => n + 1);
        }}
        onChange={value => setAnnouncementText(value)}
        fontSize={TYPE.body}
        placeholder="Write your announcement…"
        placeholderColor={COLORS.inputPlaceholder}
        color={COLORS.inputText}
        uiBackground={{ color: COLORS.inputBackground }}
        uiTransform={{
          width: '100%',
          height: 110,
          borderRadius: RADIUS.md,
          borderWidth: 1,
          borderColor: COLORS.inputBorder,
          margin: { bottom: SPACING.xl },
        }}
      />

      <UiEntity
        uiTransform={{
          width: '100%',
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
        }}
      >
        <ActionLink
          label="Clear all"
          iconName="trash"
          color={COLORS.textSecondary}
          onClick={() => {
            clearAll();
            setClearNonce(n => n + 1);
          }}
        />
        <PillButton
          id="text_announcement_control_share"
          label="Share"
          iconName="send"
          variant="filled"
          onClick={() => {
            if (!state.textAnnouncementControl.text) return;
            share(state.textAnnouncementControl.text, player);
            setClearNonce(n => n + 1);
          }}
        />
      </UiEntity>
    </UiEntity>
  );
}

// The announcements this player closed.
const hidden = new Set<string>();

/** The latest announcement, at the bottom of every player's screen until they close it. */
export function TextAnnouncements({ engine }: { engine: IEngine }) {
  const { TextAnnouncements: Announcements } = getComponents(engine);
  const announcement = Announcements.getOrNull(state.adminToolkitUiEntity);
  if (!announcement?.text || hidden.has(announcement.id)) return null;

  return (
    <UiEntity
      uiTransform={{
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'flex-end',
        height: '100%',
        width: '100%',
      }}
    >
      <UiEntity
        key={announcement.id}
        uiTransform={{
          flexDirection: 'column',
          height: 150,
          width: 400,
          margin: { bottom: 10 },
          padding: 10,
          borderRadius: RADIUS.md,
        }}
        uiBackground={{ color: COLORS.panel }}
      >
        <UiEntity
          uiTransform={{ alignSelf: 'center', justifyContent: 'center', height: 50, width: 50 }}
          uiBackground={{
            texture: { src: assetUrl('icons/text-announcement-chat-message.png') },
            textureMode: 'stretch',
            color: { r: 1, g: 1, b: 1, a: 1 },
          }}
        />
        <Label
          uiTransform={{ alignItems: 'center', justifyContent: 'center' }}
          fontSize={TYPE.subtitle}
          color={COLORS.textPrimary}
          value={announcement.text}
        />
        {announcement.author ? (
          <Label
            uiTransform={{ alignItems: 'flex-end', justifyContent: 'flex-end' }}
            fontSize={TYPE.caption}
            color={COLORS.textSecondary}
            value={`- ${announcement.author}`}
          />
        ) : null}
        <UiEntity
          uiTransform={{
            height: 24,
            width: 24,
            positionType: 'absolute',
            position: { top: 5, right: 5 },
          }}
          uiBackground={{
            texture: { src: assetUrl('icons/text-announcement-close-button.png') },
            textureMode: 'stretch',
          }}
          onMouseDown={() => {
            hidden.add(announcement.id);
          }}
        />
      </UiEntity>
    </UiEntity>
  );
}
