/** @jsx ReactEcs.createElement */
import ReactEcs, { Dropdown, Label, UiEntity } from '@dcl/sdk/react-ecs';
import { COLORS, TYPE } from '@dcl/asset-packs/dist/admin-toolkit-ui/panel-api';
import {
  activeCast,
  castGeneration,
  castState,
  refusal,
  sendCast,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/cast';
import { Button, Dialog, TextField, assetUrl } from './controls';
import { isPresentationBot, sourceLabel, type Speaker, type Track } from './video';

// The video tab's two dialogs: the Cast room's speakers, and Share presentation.

const SPEAKERS_PER_PAGE = 10;

const pageColor = (disabled: boolean) => (disabled ? COLORS.textDisabled : COLORS.textPrimary);

function SpeakerRow({
  speaker,
  activeTrackSid,
  hovered,
  onSelectTrack,
  onHoverEnter,
  onHoverLeave,
}: {
  key?: string;
  speaker: Speaker;
  activeTrackSid: string | undefined;
  hovered: boolean;
  onSelectTrack: (track: Track) => void;
  onHoverEnter: () => void;
  onHoverLeave: () => void;
}) {
  const bot = isPresentationBot(speaker.name);
  const activeIndex = activeTrackSid
    ? speaker.tracks.findIndex(track => track.sid === activeTrackSid)
    : -1;
  const active = activeIndex !== -1;
  const label = active ? sourceLabel(speaker.tracks[activeIndex].sourceType) : 'Showcase';
  const textColor = hovered ? COLORS.primary : active ? COLORS.textPrimary : COLORS.textSecondary;
  const pick = { height: 32, width: 180, borderWidth: 0, borderColor: COLORS.transparent };

  return (
    <UiEntity uiTransform={{ flexDirection: 'column' }}>
      <UiEntity
        uiTransform={{
          flexDirection: 'row',
          justifyContent: 'space-between',
          alignItems: 'center',
          height: 36,
          padding: { left: 8, right: 8 },
          margin: { top: 2, bottom: 2 },
        }}
      >
        <UiEntity uiTransform={{ height: '100%', justifyContent: 'center' }}>
          <UiEntity
            uiTransform={{ alignItems: 'center', justifyContent: 'center', margin: { right: 8 } }}
          >
            <UiEntity
              uiTransform={{ width: 20, height: 20 }}
              uiBackground={{
                textureMode: 'stretch',
                texture: { src: assetUrl('icons/person-outline.png') },
              }}
            />
          </UiEntity>
          <UiEntity uiTransform={{ flexDirection: 'column', justifyContent: 'center' }}>
            <Label
              value={`<b>${bot ? 'Presentation' : speaker.name}</b>`}
              fontSize={14}
              color={COLORS.textPrimary}
            />
          </UiEntity>
        </UiEntity>
        <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center' }}>
          {bot ? (
            <Button
              id={`showcase-activate-${speaker.identity}`}
              value={active ? '<b>Active</b>' : '<b>Activate</b>'}
              variant={active ? 'primary' : 'secondary'}
              disabled={active}
              fontSize={14}
              color={COLORS.textPrimary}
              uiTransform={pick}
              onMouseDown={() => {
                const track = speaker.tracks[0];
                if (track) onSelectTrack(track);
              }}
            />
          ) : (
            <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center' }}>
              <UiEntity
                uiTransform={{
                  width: 16,
                  height: 16,
                  margin: { right: 4 },
                  display: active ? 'flex' : 'none',
                }}
                uiBackground={{
                  textureMode: 'stretch',
                  texture: { src: assetUrl('icons/star.png') },
                }}
              />
              <UiEntity
                uiTransform={{ width: 200, height: 32 }}
                onMouseEnter={onHoverEnter}
                onMouseLeave={onHoverLeave}
              >
                <Dropdown
                  key={`showcase-dropdown-${speaker.identity}-${activeTrackSid ?? 'none'}`}
                  acceptEmpty
                  emptyLabel={label}
                  options={speaker.tracks.map(track => sourceLabel(track.sourceType))}
                  selectedIndex={-1}
                  onChange={(index: number) => {
                    const track = speaker.tracks[index];
                    if (track) onSelectTrack(track);
                  }}
                  textAlign="middle-left"
                  fontSize={14}
                  uiTransform={pick}
                  uiBackground={{ color: hovered ? COLORS.surfaceElevated : COLORS.transparent }}
                  color={textColor}
                />
              </UiEntity>
            </UiEntity>
          )}
        </UiEntity>
      </UiEntity>
      <UiEntity
        uiTransform={{ width: '100%', height: 1 }}
        uiBackground={{ color: COLORS.divider }}
      />
    </UiEntity>
  );
}

/** The Cast room's speakers: which one, or which of their tracks, the screen shows. */
export function SpeakerShowcase({
  participants,
  activeTrackSid,
  onSelectTrack,
  onSetDefault,
  onClose,
}: {
  participants: Speaker[];
  activeTrackSid: string | undefined;
  onSelectTrack: (track: Track) => void;
  onSetDefault: () => void;
  onClose: () => void;
}) {
  const [page, setPage] = ReactEcs.useState(1);
  const [hovered, setHovered] = ReactEcs.useState<string | undefined>(undefined);
  const automatic = !activeTrackSid;

  const totalPages = Math.ceil(participants.length / SPEAKERS_PER_PAGE);
  const start = (page - 1) * SPEAKERS_PER_PAGE;
  const shown = participants.slice(start, Math.min(start + SPEAKERS_PER_PAGE, participants.length));
  const pageIcon = { width: 25, height: 25 };

  const pagination = participants.length > SPEAKERS_PER_PAGE && (
    <UiEntity
      uiTransform={{
        flexDirection: 'row',
        justifyContent: 'space-between',
        alignItems: 'center',
        margin: { top: 12 },
        padding: { left: 8, right: 8 },
      }}
    >
      <Button
        id="showcase-prev"
        value="Prev"
        variant="secondary"
        disabled={page <= 1}
        fontSize={14}
        icon={assetUrl('icons/chevron-back.png')}
        iconTransform={{ ...pageIcon, margin: { left: 8 } }}
        iconBackground={{ color: pageColor(page <= 1) }}
        color={pageColor(page <= 1)}
        labelTransform={{ margin: { right: 10 } }}
        uiTransform={{ height: 42, alignItems: 'center' }}
        onMouseDown={() => setPage(page - 1)}
      />
      <Label
        value={`Page ${page}/${totalPages}`}
        fontSize={14}
        color={COLORS.textSecondary}
      />
      <Button
        id="showcase-next"
        value="<b>Next</b>"
        variant="secondary"
        fontSize={14}
        iconRight={assetUrl('icons/chevron-forward.png')}
        iconRightTransform={{ ...pageIcon, margin: { right: 8 } }}
        iconRightBackground={{ color: pageColor(page >= totalPages) }}
        labelTransform={{ margin: { left: 10 } }}
        color={pageColor(page >= totalPages)}
        disabled={page >= totalPages}
        uiTransform={{ height: 42, alignItems: 'center' }}
        onMouseDown={() => setPage(page + 1)}
      />
    </UiEntity>
  );

  return (
    <Dialog
      id="showcase"
      title="SPEAKER SHOWCASE"
      titleFontSize={20}
      headerIcon={{
        textureMode: 'stretch',
        texture: { src: assetUrl('icons/admin-panel-verified-user.png') },
      }}
      headerIconSize={24}
      headerMarginBottom={16}
      counterText={`(${participants.length} Speakers)`}
      counterFontSize={14}
      width={650}
      height={650}
      padding={16}
      onClose={onClose}
      footer={pagination || undefined}
    >
      <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
        <UiEntity
          uiTransform={{
            flexDirection: 'row',
            alignItems: 'center',
            alignSelf: 'flex-start',
            justifyContent: 'space-between',
            width: '100%',
            borderWidth: 1,
            borderColor: COLORS.white,
            borderRadius: 8,
            padding: 8,
            margin: { bottom: 12 },
          }}
          uiBackground={{ color: COLORS.surface }}
        >
          <UiEntity uiTransform={{ flexDirection: 'column' }}>
            <Label
              value="Automatic Showcase"
              fontSize={14}
              color={COLORS.textPrimary}
            />
            <Label
              value="Speakers will be automatically featured when they speak"
              fontSize={12}
              color={COLORS.textSecondary}
            />
          </UiEntity>
          <Button
            id="showcase-default-speaker"
            value={automatic ? 'Active' : 'Turn On'}
            variant="secondary"
            disabled={automatic}
            fontSize={14}
            color={COLORS.textPrimary}
            icon={assetUrl('icons/star.png')}
            iconTransform={{
              width: 16,
              height: 16,
              margin: { right: 4 },
              display: automatic ? 'flex' : 'none',
            }}
            iconBackground={{ color: COLORS.textPrimary }}
            uiTransform={{
              height: 42,
              alignItems: 'center',
              justifyContent: 'center',
              padding: { left: 12, right: 12 },
              ...(automatic ? { borderColor: COLORS.transparent } : {}),
            }}
            onMouseDown={() => {
              if (!automatic) onSetDefault();
            }}
          />
        </UiEntity>

        <UiEntity uiTransform={{ flexDirection: 'column', width: '100%', margin: { top: 16 } }}>
          {participants.length === 0 && (
            <UiEntity
              uiTransform={{
                width: '100%',
                justifyContent: 'center',
                alignItems: 'center',
                margin: { top: 16 },
              }}
            >
              <Label
                value="No current active participants in the Cast"
                fontSize={16}
                color={COLORS.textSecondary}
              />
            </UiEntity>
          )}
          {shown.map(speaker => (
            <SpeakerRow
              key={speaker.identity}
              speaker={speaker}
              activeTrackSid={activeTrackSid}
              hovered={hovered === speaker.identity}
              onSelectTrack={onSelectTrack}
              onHoverEnter={() => setHovered(speaker.identity)}
              onHoverLeave={() => setHovered(undefined)}
            />
          ))}
        </UiEntity>
      </UiEntity>
    </Dialog>
  );
}

const PRESENT = ['present', 'slides'];

/** Asks for the URL of a PDF or PPTX file and has the Cast room's presenter show it. */
export function SharePresentationModal({ onClose }: { onClose: () => void }) {
  const [url, setUrl] = ReactEcs.useState('');
  const [sent, setSent] = ReactEcs.useState(false);
  const [started, setStarted] = ReactEcs.useState(false);
  const [empty, setEmpty] = ReactEcs.useState(false);
  const attachGen = castGeneration();
  const following = castState();
  const isLoading = following?.tag === 'following' && PRESENT.includes(following.write?.of ?? '');
  const busy = following?.tag !== 'following' || Boolean(following.write);
  // The Cast state keeps one refusal, and a later failure of another request replaces it. The
  // refusal of this share stays until the admin types or shares again.
  const [failed, setFailed] = ReactEcs.useState('');
  const refused = sent ? refusal(following, PRESENT) : '';
  ReactEcs.useEffect(() => {
    if (refused) setFailed(refused);
  }, [refused]);
  const error = empty ? 'Please enter a URL' : refused || failed;

  // Close only after a `present` or `slides` write was seen in flight and settled without error.
  ReactEcs.useEffect(() => {
    if (sent && started && !isLoading && !error) onClose();
  }, [sent, started, isLoading, error]);

  const share = () => {
    const trimmed = url.trim();
    setEmpty(!trimmed);
    if (!trimmed) return;
    const live = activeCast(attachGen);
    if (!live || live.write) return;
    setFailed('');
    sendCast({ do: 'present', file: trimmed });
    const after = activeCast(attachGen);
    setStarted(after?.tag === 'following' && PRESENT.includes(after.write?.of ?? ''));
    setSent(true);
  };

  return (
    <Dialog
      id="share-presentation"
      title="Share Presentation"
      onClose={onClose}
      width={480}
    >
      <UiEntity uiTransform={{ flexDirection: 'column', width: '100%', margin: { top: 16 } }}>
        <Label
          value="Paste a URL to a PDF or PPTX file"
          fontSize={TYPE.body}
          color={COLORS.textSecondary}
          uiTransform={{ margin: { bottom: 8 } }}
        />
        <TextField
          onChange={value => {
            setEmpty(false);
            setFailed('');
            setSent(false);
            setStarted(false);
            setUrl(value);
          }}
          value={url}
          placeholder="https://example.com/slides.pdf"
          invalid={!!error}
          uiTransform={{ width: '100%' }}
        />
        {!!error && (
          <Label
            value={error}
            fontSize={TYPE.caption}
            color={COLORS.danger}
            uiTransform={{ margin: { top: 8 } }}
          />
        )}
        <UiEntity
          uiTransform={{
            flexDirection: 'row',
            justifyContent: 'flex-end',
            width: '100%',
            margin: { top: 16 },
          }}
        >
          <Button
            id="share_presentation_cancel"
            value="<b>Cancel</b>"
            variant="secondary"
            fontSize={TYPE.button}
            color={COLORS.textPrimary}
            uiTransform={{ height: 42, padding: { left: 16, right: 16 }, margin: { right: 8 } }}
            onMouseDown={onClose}
          />
          <Button
            id="share_presentation_submit"
            value={isLoading ? '<b>Sharing...</b>' : '<b>Share</b>'}
            fontSize={TYPE.button}
            disabled={busy}
            uiTransform={{ height: 42, padding: { left: 16, right: 16 } }}
            onMouseDown={share}
          />
        </UiEntity>
      </UiEntity>
    </Dialog>
  );
}
