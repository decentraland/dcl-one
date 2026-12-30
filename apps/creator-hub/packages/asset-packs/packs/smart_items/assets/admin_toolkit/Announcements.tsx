/** @jsx ReactEcs.createElement */
import ReactEcs, { Input, Label, UiEntity } from '@dcl/sdk/react-ecs';
import type players from '@dcl/sdk/players';
import { announce, clearAnnouncement, currentAnnouncement } from './client';
import { ActionLink, PillButton, assetUrl } from './controls';
import { setAnnouncementText, state } from './panel';
import { COLORS, RADIUS, SPACING, TYPE } from './theme';

// Text announcements: the admin panel's tab that writes one, and the card that shows it to every
// player. The scene's server sends it to everyone (server.ts).

/** An announcement has 90 characters at most. */
const ANNOUNCEMENT_MAX = 90;

type Player = ReturnType<(typeof players)['getPlayer']>;

/** The draft this admin shared last, and the announcement that was up before it. */
let shared: { draft: string; before: string | undefined } | undefined;
// Another number mounts the Input again, which empties it.
let emptied = 0;

function emptyDraft() {
  shared = undefined;
  setAnnouncementText('');
  emptied += 1;
}

/** Sends the draft. It stays in its field until the server announces it, as it may be refused. */
function share(draft: string, player: Player) {
  const before = currentAnnouncement()?.id;
  if (draft && announce(draft.slice(0, ANNOUNCEMENT_MAX), player?.name ?? '')) {
    shared = { draft, before };
  }
}

/** Empties the draft once the server announced it, unless the admin changed it meanwhile. */
function emptySharedDraft() {
  const up = currentAnnouncement();
  if (!shared || !up || up.id === shared.before) return;
  if (up.text !== shared.draft.slice(0, ANNOUNCEMENT_MAX)) return;
  if (state.textAnnouncementControl.text === shared.draft) emptyDraft();
  else shared = undefined;
}

export function TextAnnouncementsControl({ player }: { player: Player }) {
  emptySharedDraft();
  const length = state.textAnnouncementControl.text.length;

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
        key={`announcement-input-${emptied}`}
        onSubmit={value => {
          // The explorer can submit a text without a change before it.
          if (value) setAnnouncementText(value);
          share(value, player);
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
            if (clearAnnouncement()) emptyDraft();
          }}
        />
        <PillButton
          id="text_announcement_control_share"
          label="Share"
          iconName="send"
          variant="filled"
          onClick={() => share(state.textAnnouncementControl.text, player)}
        />
      </UiEntity>
    </UiEntity>
  );
}

// The announcements this player closed.
const hidden = new Set<string>();

/** The latest announcement, at the bottom of every player's screen until they close it. */
export function TextAnnouncements() {
  const announcement = currentAnnouncement();
  if (!announcement || hidden.has(announcement.id)) return null;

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
