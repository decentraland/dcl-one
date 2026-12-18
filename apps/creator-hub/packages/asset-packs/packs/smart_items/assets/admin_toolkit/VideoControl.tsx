/** @jsx ReactEcs.createElement */
import ReactEcs, { Dropdown, Label, UiEntity } from '@dcl/sdk/react-ecs';
import type { Entity, IEngine } from '@dcl/sdk/ecs';
import type { Show, StreamKey } from '@dcl/sdk/cast';
import { copyToClipboard, openExternalUrl } from '~system/RestrictedActions';
import {
  COLORS,
  RADIUS,
  SPACING,
  TYPE,
  ActivePill,
  Divider,
  FieldLabel,
  Icon,
  SectionHeader,
  Surface,
  state,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/panel-api';
import {
  ask,
  closeSharePresentation,
  closeShowcase,
  followVideoSubTab,
  openSharePresentation,
  openShowcase,
  selectVideoPlayer,
  selectVideoSubTab,
  setParticipants,
  setUrlEdited,
  showKey,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/actions';
import { getAdminMessageBus } from '@dcl/asset-packs/dist/admin-toolkit-ui/admin-message-bus';
import {
  ASK,
  activeCast,
  castGeneration,
  castState,
  keyView,
  onCastClose,
  sendCast,
  type KeyView,
} from '@dcl/asset-packs/dist/admin-toolkit-ui/cast';
import {
  ActionLink,
  Button,
  CopyButton,
  CopyRow,
  ErrorLine,
  HelpIcon,
  LoadingDots,
  PillButton,
  Segmented,
  Slider,
  TEXT_FIELD_HEIGHT,
  TextField,
  iconUrl,
} from './controls';
import {
  CAST_SRC_PREFIX,
  LIVEKIT_STREAM_SRC,
  activeTracks,
  clearInterval,
  groupTracksBySpeaker,
  isVideoUrl,
  screenControls,
  selectedScreen,
  setInterval,
  soundDisabled,
  urlAction,
  videoScreens,
  type MediaSource,
  type ScreenVideo,
  type Track,
} from './video';

// The admin panel's video tab: what the selected screen plays (a video URL, the scene's stream or
// its DCL Cast room) and its playback. The screens' state, the admin message bus that sends every
// change to all players and the DCL Cast connection come from @dcl/asset-packs; the tab is drawn
// here.

const SECTION_PADDING = {
  left: SPACING.xxl,
  right: SPACING.xxl,
  top: SPACING.xl,
  bottom: SPACING.xl,
};

const VIDEO_PLAYER_HELP =
  'https://docs.decentraland.org/creator/scene-editor/interactivity/video-screen';
const STREAMING_HELP = 'https://docs.decentraland.org/creator/scene-editor/live-ops/live-streaming';
// Shown only when the gatekeeper's answer names no ingress URL. The stream key belongs to the
// ingress the gatekeeper created it on, so its `url` is the server to publish to.
const FALLBACK_RTMP_SERVER_URL = 'rtmps://dcl.rtmp.livekit.cloud/x';

type ScreenProps = {
  engine: IEngine;
  entity: Entity;
  video: ScreenVideo;
};

export function VideoControl({ engine }: { engine: IEngine }) {
  const [selectedEntity, selectedVideo] = selectedScreen(engine) ?? [];
  const screens = videoScreens(engine);
  const selected = state.videoControl.selectedTab;

  // What the screen plays is the scene's state, the same for every admin: the panel opens on its
  // section and goes to it when any admin changes it. A presentation is run from DCL Cast.
  const active = selectedEntity && getAdminMessageBus().source(selectedEntity);
  const following = castState();
  const presenting = following?.tag === 'following' && following.show.tag !== 'none';
  const playing = presenting ? 'dcl-cast' : active;
  ReactEcs.useEffect(() => {
    selectVideoSubTab(playing ?? 'live');
  }, [state.videoControl.selectedVideoPlayer]);
  // A source that ends moves nothing: the admin stays on the section of the last press.
  ReactEcs.useEffect(() => {
    if (playing) followVideoSubTab(playing);
  }, [active, presenting]);

  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
      <UiEntity uiTransform={{ flexDirection: 'column', width: '100%', padding: SECTION_PADDING }}>
        <SectionHeader
          title="Video screens"
          right={!!active && <ActivePill />}
        />

        {screens.length > 1 && (
          <UiEntity
            uiTransform={{ flexDirection: 'column', width: '100%', margin: { top: SPACING.xl } }}
          >
            <FieldLabel text="Screen" />
            <Dropdown
              options={screens.map(screen => screen.customName)}
              selectedIndex={state.videoControl.selectedVideoPlayer ?? 0}
              onChange={idx => selectVideoPlayer(idx)}
              textAlign="middle-left"
              fontSize={TYPE.body}
              color={COLORS.inputText}
              uiTransform={{
                width: '100%',
                height: 40,
                borderRadius: RADIUS.md,
                borderWidth: 1,
                borderColor: COLORS.inputBorder,
              }}
              uiBackground={{ color: COLORS.inputBackground }}
            />
          </UiEntity>
        )}

        <UiEntity
          uiTransform={{ flexDirection: 'column', width: '100%', margin: { top: SPACING.xl } }}
        >
          <FieldLabel text="Media source" />
          <Segmented<MediaSource>
            options={[
              { key: 'video-url', label: 'URL', icon: 'play' },
              { key: 'dcl-cast', label: 'DCL Cast', icon: 'tv' },
              { key: 'live', label: 'Stream', icon: 'broadcast' },
            ]}
            selected={selected}
            onSelect={selectVideoSubTab}
          />
        </UiEntity>
      </UiEntity>

      {selected && selectedEntity && (
        <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
          <Divider />
          <UiEntity
            uiTransform={{ flexDirection: 'column', width: '100%', padding: SECTION_PADDING }}
          >
            {selected === 'video-url' && (
              <VideoUrl
                engine={engine}
                entity={selectedEntity}
                video={selectedVideo}
              />
            )}
            {selected === 'live' && (
              <LiveStream
                engine={engine}
                entity={selectedEntity}
                video={selectedVideo}
              />
            )}
            {selected === 'dcl-cast' && (
              <DclCast
                engine={engine}
                entity={selectedEntity}
                video={selectedVideo}
              />
            )}
          </UiEntity>
        </UiEntity>
      )}
    </UiEntity>
  );
}

function Description({ text, height }: { text: string; height: number }) {
  return (
    <UiEntity
      uiTransform={{ width: '100%', height, margin: { top: SPACING.lg, bottom: SPACING.xl } }}
      uiText={{
        value: text,
        fontSize: TYPE.label,
        color: COLORS.textSecondary,
        textAlign: 'top-left',
        textWrap: 'wrap',
      }}
    />
  );
}

function VolumeSlider({ engine, entity, video }: ScreenProps) {
  const volume = video?.volume ?? 1;
  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%', margin: { top: SPACING.xl } }}>
      <FieldLabel text="Volume" />
      <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center', width: '100%' }}>
        <Icon
          name="volume"
          size={18}
          color={COLORS.textSecondary}
          uiTransform={{ margin: { right: SPACING.lg } }}
        />
        {soundDisabled(engine) ? (
          <Label
            value="Sound is disabled for all screens"
            fontSize={TYPE.body}
            color={COLORS.textSecondary}
          />
        ) : (
          <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center', flexGrow: 1 }}>
            <Slider
              value={volume}
              onSet={v => screenControls(engine, entity).setVolume(v)}
            />
            <UiEntity
              uiTransform={{ margin: { left: SPACING.lg } }}
              uiText={{
                value: `${Math.round(volume * 100)}%`,
                fontSize: TYPE.body,
                color: COLORS.textPrimary,
              }}
            />
          </UiEntity>
        )}
      </UiEntity>
    </UiEntity>
  );
}

// ── URL ────────────────────────────────────────────────────────────────────────

// A stream or DCL Cast source is not a URL the admin can edit, so the field starts empty for it.
function toInputURL(src: string | undefined): string {
  return !src || src.startsWith(CAST_SRC_PREFIX) ? '' : src;
}

const PLAYBACK_BUTTON = {
  flexGrow: 1,
  flexBasis: 0,
  height: 34,
  padding: { left: 4, right: 4 },
  margin: { right: SPACING.md },
};

export function VideoUrl({ engine, entity, video }: ScreenProps) {
  // What the screen plays comes from the bus, never from `video.src`: a visitor can write the
  // component, and this text is what one click sends to every client. A screen that the bus keeps
  // no state for reads as a screen that plays nothing.
  const src = getAdminMessageBus().src(entity);
  // Start from the screen's current URL so returning to this panel offers Deactivate at once.
  // Starting empty and filling the field in later can leave the draft empty while the field shows
  // the URL: @dcl/react-ecs skips writing a value equal to the field's last reported text.
  const currentURL = toInputURL(src);
  const [videoURL, setVideoURL] = ReactEcs.useState(currentURL);
  ReactEcs.useEffect(() => {
    setVideoURL(currentURL);
    setUrlEdited(false);
    return () => setUrlEdited(false);
  }, [entity]);
  // The URL that any admin puts on the screen is the field's text on every panel, except where
  // this admin typed another one: the control must keep the meaning it had when the admin read it.
  ReactEcs.useEffect(() => {
    if (currentURL && !state.videoControl.urlEdited) setVideoURL(currentURL);
  }, [currentURL]);
  const onType = (text: string) => {
    setVideoURL(text);
    setUrlEdited(!!text && text !== currentURL);
  };
  const controls = screenControls(engine, entity);
  const isActive = !!src && isVideoUrl(src);
  const primaryLabel = urlAction(src, videoURL);

  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
      <SectionHeader
        title="Video URL"
        right={<HelpIcon onClick={() => openExternalUrl({ url: VIDEO_PLAYER_HELP })} />}
      />
      <Description
        text="Paste an .m3u8 video URL to play it on this screen."
        height={20}
      />

      <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center', width: '100%' }}>
        <TextField
          onChange={onType}
          value={videoURL}
          placeholder="Paste your video URL"
          uiTransform={{ flexGrow: 1, flexBasis: 0, minWidth: 0, margin: { right: SPACING.md } }}
        />
        <PillButton
          id="video_control_url_activate"
          label={primaryLabel}
          variant="filled"
          disabled={primaryLabel !== 'Deactivate' && !isVideoUrl(videoURL)}
          uiTransform={{ flexShrink: 0 }}
          onClick={() => {
            controls.setSource(primaryLabel === 'Deactivate' ? '' : videoURL);
            setUrlEdited(false);
          }}
        />
      </UiEntity>

      <UiEntity
        uiTransform={{ flexDirection: 'column', width: '100%', margin: { top: SPACING.xl } }}
      >
        <FieldLabel text="Playback" />
        <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center', width: '100%' }}>
          <PillButton
            id="video_control_play"
            label="Play"
            iconName="play"
            variant="outlined"
            disabled={!isActive}
            uiTransform={PLAYBACK_BUTTON}
            onClick={() => controls.play()}
          />
          <PillButton
            id="video_control_pause"
            label="Pause"
            iconName="pause"
            variant="outlined"
            disabled={!isActive}
            uiTransform={PLAYBACK_BUTTON}
            onClick={() => controls.pause()}
          />
          <PillButton
            id="video_control_restart"
            label="Restart"
            iconName="refresh"
            variant="outlined"
            disabled={!isActive}
            uiTransform={PLAYBACK_BUTTON}
            onClick={() => controls.restart()}
          />
          <UiEntity
            uiTransform={{
              width: 36,
              height: 34,
              borderRadius: RADIUS.md,
              borderWidth: 1,
              borderColor: COLORS.outline,
              alignItems: 'center',
              justifyContent: 'center',
            }}
            uiBackground={{ color: video?.loop ? COLORS.primary : COLORS.transparent }}
            onMouseDown={() => isActive && controls.setLoop(!video?.loop)}
          >
            <Icon
              name="loop"
              size={15}
              color={
                !isActive ? COLORS.textDisabled : video?.loop ? COLORS.white : COLORS.textTertiary
              }
            />
          </UiEntity>
        </UiEntity>
      </UiEntity>

      <VolumeSlider
        engine={engine}
        entity={entity}
        video={video}
      />
    </UiEntity>
  );
}

// ── Stream key status ──────────────────────────────────────────────────────────

const KEY_BUTTON = { height: 40, padding: { left: 16, right: 16 } };

/** What both room sections show around the key: a notice, the wait, the way to a key, a refusal. */
function KeyStatus({
  engine,
  view,
  get,
  onGet,
}: {
  engine: IEngine;
  view: KeyView;
  /** The label of the button that gets a key, where the section offers one. */
  get: string | false;
  onGet(): void;
}) {
  return (
    <UiEntity uiTransform={{ flexDirection: 'column', alignItems: 'center', width: '100%' }}>
      {!!view.notice && (
        <Label
          value={view.notice}
          fontSize={TYPE.label}
          color={COLORS.danger}
          uiTransform={{ margin: { bottom: SPACING.lg } }}
        />
      )}
      {view.tag === 'loading' && (
        <LoadingDots
          engine={engine}
          uiTransform={{ minHeight: 120 }}
        />
      )}
      {!!get && (
        <Button
          id="video_control_live_generate_key"
          value={`<b>${get}</b>`}
          fontSize={TYPE.subtitle}
          uiTransform={{ ...KEY_BUTTON, margin: { top: SPACING.xl, bottom: SPACING.xl } }}
          onMouseDown={onGet}
        />
      )}
      {!!view.error && <ErrorLine text={view.error} />}
    </UiEntity>
  );
}

/** The open confirmation: it sends its command only on the second click. */
function Confirm() {
  const attachGen = castGeneration();
  const { title, text, label, cmd } = ASK[state.videoControl.ask!];
  const current = castState();
  const busy = current?.tag !== 'following' || Boolean(current.write);
  // Each row states its height: with free-size rows the web explorer drew the panel higher than
  // its content.
  const row = {
    width: '100%' as const,
    flexDirection: 'row' as const,
    justifyContent: 'center' as const,
  };
  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
      <UiEntity
        uiTransform={{ ...row, height: 24, margin: { top: 36 } }}
        uiText={{ value: `<b>${title}</b>`, fontSize: TYPE.subtitle, color: COLORS.textPrimary }}
      />
      <UiEntity
        uiTransform={{ ...row, height: 36, margin: { top: 6, bottom: 24 } }}
        uiText={{ value: text, fontSize: TYPE.body, color: COLORS.textSecondary, textWrap: 'wrap' }}
      />
      <UiEntity uiTransform={{ ...row, height: 40, margin: { bottom: 36 } }}>
        <Button
          id="stream_key_cancel_remove"
          value="<b>Cancel</b>"
          variant="secondary"
          color={COLORS.textPrimary}
          uiTransform={{ ...KEY_BUTTON, margin: { right: 16 } }}
          onMouseDown={() => {
            if (!activeCast(attachGen)) return;
            ask(undefined);
          }}
        />
        <Button
          id="stream_key_confirm_remove"
          value={`<b>${label}</b>`}
          disabled={busy}
          uiTransform={KEY_BUTTON}
          onMouseDown={() => {
            const live = activeCast(attachGen);
            if (!live || live.write) return;
            sendCast(cmd);
            ask(undefined);
          }}
        />
      </UiEntity>
    </UiEntity>
  );
}

// ── Stream ─────────────────────────────────────────────────────────────────────

function LiveStream({ engine, entity, video }: ScreenProps) {
  if (state.videoControl.ask) return <Confirm />;
  const attachGen = castGeneration();
  const view = keyView();

  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
      <SectionHeader
        title="Stream"
        right={<HelpIcon onClick={() => openExternalUrl({ url: STREAMING_HELP })} />}
      />
      <Description
        text="Use this RTMP server and stream key in your broadcasting software to stream to this screen."
        height={36}
      />
      <KeyStatus
        engine={engine}
        view={view}
        get={view.tag === 'none' && 'Get Stream Key'}
        onGet={() => {
          if (!activeCast(attachGen)) return;
          sendCast({ do: 'generate' });
        }}
      />
      {view.tag === 'key' && (
        <StreamKeyFields
          engine={engine}
          entity={entity}
          video={video}
          view={view}
        />
      )}
    </UiEntity>
  );
}

// A read-only field (RTMP server, stream key) with an optional trailing control.
function ReadonlyField({ value, trailing }: { value: string; trailing?: ReactEcs.JSX.Element }) {
  return (
    <UiEntity
      uiTransform={{
        flexGrow: 1,
        flexBasis: 0,
        minWidth: 0,
        height: TEXT_FIELD_HEIGHT,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        borderRadius: RADIUS.md,
        borderWidth: 1,
        borderColor: COLORS.inputBorder,
        padding: { left: SPACING.xl, right: SPACING.xl },
        margin: { right: SPACING.md },
      }}
      uiBackground={{ color: COLORS.inputBackground }}
    >
      <Label
        value={value}
        fontSize={TYPE.body}
        color={COLORS.textPrimary}
      />
      {trailing ? trailing : <UiEntity uiTransform={{ width: 0, height: 0 }} />}
    </UiEntity>
  );
}

function StreamKeyFields({
  engine,
  entity,
  video,
  view: { key, expires, soon },
}: ScreenProps & { view: KeyView & { tag: 'key' } }) {
  const attachGen = castGeneration();
  const controls = screenControls(engine, entity);
  const rtmpServerUrl = key.url || FALLBACK_RTMP_SERVER_URL;
  const shown =
    state.videoControl.keyShown?.key === key.key && Date.now() < state.videoControl.keyShown.until;
  const isLive = getAdminMessageBus().source(entity) === 'live';
  // The key that the Cast connection holds now, if it is still the one on screen.
  const liveKey = () => {
    const live = activeCast(attachGen);
    return live && 'key' in live.key && live.key.key.key === key.key ? live.key.key : undefined;
  };

  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
      <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
        <FieldLabel text="RTMP server" />
        <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center', width: '100%' }}>
          <ReadonlyField value={rtmpServerUrl} />
          <CopyButton
            id="video_control_copy_rtmp_server"
            onCopy={() => {
              const live = liveKey();
              if (live) copyToClipboard({ text: live.url || FALLBACK_RTMP_SERVER_URL });
            }}
          />
        </UiEntity>
      </UiEntity>

      <UiEntity
        uiTransform={{ flexDirection: 'column', width: '100%', margin: { top: SPACING.xl } }}
      >
        <FieldLabel text="Stream key" />
        <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center', width: '100%' }}>
          <ReadonlyField
            value={shown ? key.key : '••••••••••••'}
            trailing={
              <UiEntity
                uiTransform={{ width: 16, height: 16 }}
                uiBackground={{ color: COLORS.transparent }}
                onMouseDown={() => {
                  if (liveKey()) showKey(shown ? undefined : key.key);
                }}
              >
                <Icon
                  name={shown ? 'eyeoff' : 'eye'}
                  size={16}
                  color={COLORS.textSecondary}
                />
              </UiEntity>
            }
          />
          <CopyButton
            id="video_control_copy_stream_key"
            onCopy={() => {
              const live = liveKey();
              if (live) copyToClipboard({ text: live.key });
            }}
          />
        </UiEntity>
        <UiEntity
          uiTransform={{ width: '100%', height: 44, margin: { top: SPACING.sm } }}
          uiText={{
            value:
              'Do not share your stream key with anyone, and be careful not to display it on screen while streaming.',
            fontSize: TYPE.label,
            color: COLORS.danger,
            textAlign: 'top-left',
            textWrap: 'wrap',
          }}
        />
      </UiEntity>

      <UiEntity
        uiTransform={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          width: '100%',
          margin: { top: SPACING.xl },
        }}
      >
        <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center' }}>
          <Icon
            name="clock"
            size={14}
            color={soon ? COLORS.danger : COLORS.textSecondary}
            uiTransform={{ margin: { right: 5 } }}
          />
          <Label
            value={`Stream expires in ${expires}`}
            fontSize={TYPE.label}
            color={soon ? COLORS.danger : COLORS.textSecondary}
          />
        </UiEntity>
        <PillButton
          id="video_control_stream_activate"
          label={isLive ? 'Deactivate' : 'Activate'}
          variant="filled"
          onClick={() => {
            if (!activeCast(attachGen)) return;
            controls.setSource(isLive ? '' : LIVEKIT_STREAM_SRC, 'live');
          }}
        />
      </UiEntity>

      <VolumeSlider
        engine={engine}
        entity={entity}
        video={video}
      />

      <Divider uiTransform={{ margin: { top: SPACING.xl } }} />
      <UiEntity
        uiTransform={{
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          width: '100%',
          margin: { top: SPACING.xl },
        }}
      >
        <ActionLink
          label="Revoke stream key"
          iconName="trash"
          color={COLORS.danger}
          onClick={() => {
            if (!activeCast(attachGen)) return;
            ask('revoke');
          }}
        />
        <ActionLink
          label="Reset stream key"
          iconName="refresh"
          color={COLORS.danger}
          onClick={() => {
            if (!activeCast(attachGen)) return;
            ask('reset');
          }}
        />
      </UiEntity>
    </UiEntity>
  );
}

// ── DCL Cast ───────────────────────────────────────────────────────────────────

let showcase: { engine: IEngine; timer: (dt: number) => void } | undefined;
let showcaseGen = 0;
let openingShowcase = false;

// A stream list read that is still pending after this time is given up.
export const STREAM_READ_DEADLINE_MS = 5000;

/**
 * Reads the stream list. A read that passes the deadline gives `undefined`, as a read with no
 * list, and its late answer is dropped: a read that never settles must not hold the Speakers
 * button or the list.
 */
function readStreams(engine: IEngine): Promise<Track[] | undefined> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (end: () => void) => {
      if (settled) return;
      settled = true;
      clearInterval(engine, deadline);
      end();
    };
    const deadline = setInterval(
      engine,
      () => settle(() => resolve(undefined)),
      STREAM_READ_DEADLINE_MS,
    );
    activeTracks().then(
      tracks => settle(() => resolve(tracks)),
      error => settle(() => reject(error)),
    );
  });
}

/** Cancels any pending speakers read and stops refreshing the speakers list. */
export function abortShowcase(): void {
  showcaseGen += 1;
  openingShowcase = false;
  if (!showcase) return;
  clearInterval(showcase.engine, showcase.timer);
  showcase = undefined;
}

onCastClose(abortShowcase);

function DclCast({ engine, entity, video }: ScreenProps) {
  if (state.videoControl.ask) return <Confirm />;
  const controls = screenControls(engine, entity);
  const attachGen = castGeneration();
  const current = castState();
  const show = current?.tag === 'following' ? current.show : { tag: 'none' as const };
  const view = keyView(current);
  const links = view.tag === 'key' && view.key.links;

  const onShowSpeakers = async () => {
    if (!activeCast(attachGen)) return;
    if (openingShowcase || state.videoControl.showcase.show) return;
    const gen = ++showcaseGen;
    openingShowcase = true;
    try {
      let reading = false;
      const refresh = async () => {
        // One read at a time: a slow read that ends late must not replace a newer list.
        if (reading || gen !== showcaseGen || !activeCast(attachGen)) return;
        reading = true;
        try {
          const tracks = await readStreams(engine);
          if (gen !== showcaseGen || !activeCast(attachGen)) return;
          if (tracks) setParticipants(groupTracksBySpeaker(tracks));
        } catch {
          // A failed read of the stream list leaves the list as it was.
        } finally {
          reading = false;
        }
      };
      await refresh();
      if (gen !== showcaseGen || !activeCast(attachGen)) return;
      if (showcase) clearInterval(showcase.engine, showcase.timer);
      const timer = setInterval(engine, () => void refresh(), 1000);
      showcase = { engine, timer };
      openShowcase({
        onSelectTrack: (track: Track) => {
          if (!activeCast(attachGen)) return;
          controls.setSource(track.sid, 'dcl-cast');
        },
        onSetDefault: () => {
          if (!activeCast(attachGen)) return;
          controls.setSource(LIVEKIT_STREAM_SRC, 'dcl-cast');
        },
        onClose: () => {
          if (gen !== showcaseGen || !activeCast(attachGen)) return;
          clearInterval(engine, timer);
          if (showcase?.timer === timer) showcase = undefined;
          showcaseGen += 1;
          closeShowcase();
        },
      });
    } finally {
      if (gen === showcaseGen) openingShowcase = false;
    }
  };

  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
      <SectionHeader
        title="DCL Cast room"
        right={
          view.tag === 'key' && (
            <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center' }}>
              <Icon
                name="clock"
                size={13}
                color={COLORS.textSecondary}
                uiTransform={{ margin: { right: SPACING.xs } }}
              />
              <UiEntity
                uiText={{
                  value: `Expires in ${view.expires}`,
                  fontSize: TYPE.label,
                  color: COLORS.textSecondary,
                }}
              />
            </UiEntity>
          )
        }
      />
      <Description
        text="Stream camera and screen from the browser to a screen in your scene."
        height={36}
      />
      <KeyStatus
        engine={engine}
        view={view}
        get={(view.tag === 'none' || (view.tag === 'key' && !links)) && 'Get Cast links'}
        onGet={() => {
          if (!activeCast(attachGen)) return;
          sendCast({ do: 'link' });
        }}
      />
      {links ? (
        <DclCastInfo
          links={links}
          engine={engine}
          entity={entity}
          video={video}
          onShowSpeakers={onShowSpeakers}
        />
      ) : (
        show.tag !== 'none' && <PresentationPanel show={show} />
      )}
    </UiEntity>
  );
}

// The Speakers button shows whenever the Cast room is on, while presenting and idle. flexGrow lets
// it sit beside Share presentation (half width) or alone (full width).
function SpeakersButton({ onShowSpeakers }: { onShowSpeakers: () => Promise<void> }) {
  return (
    <Button
      id="dcl_cast_showcase_list"
      value="<b>Speakers</b>"
      variant="secondary"
      fontSize={TYPE.body}
      color={COLORS.textTertiary}
      icon={iconUrl('star')}
      iconTransform={{ width: 16, height: 16, margin: { right: SPACING.sm } }}
      iconBackground={{ color: COLORS.textTertiary }}
      uiTransform={{
        flexGrow: 1,
        flexBasis: 0,
        minWidth: 0,
        height: 40,
        borderRadius: RADIUS.md,
        alignItems: 'center',
        justifyContent: 'center',
      }}
      onMouseDown={() => void onShowSpeakers()}
    />
  );
}

function DclCastInfo({
  links,
  engine,
  entity,
  video,
  onShowSpeakers,
}: ScreenProps & {
  links: NonNullable<StreamKey['links']>;
  onShowSpeakers: () => Promise<void>;
}) {
  const attachGen = castGeneration();
  const controls = screenControls(engine, entity);
  const active = getAdminMessageBus().source(entity) === 'dcl-cast';
  const following = castState();
  const show = following?.tag === 'following' ? following.show : { tag: 'none' as const };
  // The links that the Cast connection holds now, if they are still the ones on screen.
  const liveLinks = () => {
    const live = activeCast(attachGen);
    return live && 'key' in live.key ? live.key.key.links : undefined;
  };

  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
      <Surface>
        <CopyRow
          id="dcl_cast_copy_stream_link"
          badge="mic"
          badgeVariant="magenta"
          title="Speaker link"
          description="Grants streaming access"
          onCopy={() => {
            const now = liveLinks();
            if (now && now.stream === links.stream) copyToClipboard({ text: now.stream });
          }}
        />
        <UiEntity
          uiTransform={{ width: '100%', height: 1 }}
          uiBackground={{ color: COLORS.border }}
        />
        <CopyRow
          id="dcl_cast_copy_watcher_link"
          badge="eye"
          badgeVariant="blue"
          title="Viewer link"
          description="Grants viewing access"
          onCopy={() => {
            const now = liveLinks();
            if (now && now.watch === links.watch) copyToClipboard({ text: now.watch });
          }}
        />
      </Surface>

      <VolumeSlider
        engine={engine}
        entity={entity}
        video={video}
      />

      <UiEntity
        uiTransform={{ flexDirection: 'column', width: '100%', margin: { top: SPACING.xl } }}
      >
        {show.tag !== 'none' ? (
          <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
            <PresentationPanel show={show} />
            <UiEntity
              uiTransform={{ flexDirection: 'row', width: '100%', margin: { top: SPACING.md } }}
            >
              <SpeakersButton onShowSpeakers={onShowSpeakers} />
            </UiEntity>
          </UiEntity>
        ) : (
          <UiEntity
            uiTransform={{
              flexDirection: 'row',
              width: '100%',
              display: active ? 'flex' : 'none',
            }}
          >
            <Button
              id="dcl_cast_share_presentation_id"
              value="<b>Share presentation</b>"
              variant="primary"
              fontSize={TYPE.body}
              icon={iconUrl('presentation')}
              iconTransform={{ width: 16, height: 16, margin: { right: SPACING.sm } }}
              iconBackground={{ color: COLORS.white }}
              uiTransform={{
                flexGrow: 1,
                flexBasis: 0,
                minWidth: 0,
                height: 40,
                borderRadius: RADIUS.md,
                alignItems: 'center',
                justifyContent: 'center',
                margin: { right: SPACING.md },
              }}
              onMouseDown={() => {
                if (!activeCast(attachGen)) return;
                openSharePresentation(closeSharePresentation);
              }}
            />
            <SpeakersButton onShowSpeakers={onShowSpeakers} />
          </UiEntity>
        )}
      </UiEntity>

      <UiEntity
        uiTransform={{ flexDirection: 'column', width: '100%', margin: { top: SPACING.xl } }}
      >
        <Divider />
        <UiEntity
          uiTransform={{
            flexDirection: 'row',
            alignItems: 'center',
            justifyContent: 'space-between',
            width: '100%',
            margin: { top: SPACING.xl },
          }}
        >
          <ActionLink
            label={active ? 'Deactivate room' : 'Activate room'}
            iconName="power"
            color={COLORS.textSecondary}
            onClick={() => {
              if (!activeCast(attachGen)) return;
              controls.setSource(active ? '' : LIVEKIT_STREAM_SRC, 'dcl-cast');
            }}
          />
          <ActionLink
            label="Reset room"
            iconName="refresh"
            color={COLORS.danger}
            onClick={() => {
              if (!activeCast(attachGen)) return;
              ask('room');
            }}
          />
        </UiEntity>
      </UiEntity>
    </UiEntity>
  );
}

const PRESENTATION_CONTROL = {
  flexGrow: 1,
  flexBasis: 0,
  minWidth: 0,
  height: 34,
  borderRadius: RADIUS.md,
  alignItems: 'center' as const,
  justifyContent: 'center' as const,
  padding: { left: 4, right: 4 },
  margin: { right: SPACING.md },
};
const PRESENTATION_ICON = { width: 15, height: 15 };

/**
 * A presentation that is on: the stop control always, the slide controls once the bot states the
 * slides (an explorer that does not deliver the bot's packets never reaches `showing`).
 */
function PresentationPanel({ show }: { show: Exclude<Show, { tag: 'none' }> }) {
  const attachGen = castGeneration();
  const slides = show.tag === 'showing' ? show.slides : undefined;
  // The pause shows only while the bot says that the video plays: a presenter that plays no video
  // (its state stays `idle`) never offers a control that it does not obey.
  const playing = slides?.video === 'playing' || slides?.video === 'loading';

  const stop = (
    <Button
      id="dcl_cast_stop"
      onlyIcon
      variant="primary"
      icon={iconUrl('stop')}
      iconTransform={PRESENTATION_ICON}
      iconBackground={{ color: COLORS.white }}
      uiTransform={{
        width: 36,
        height: 34,
        borderRadius: RADIUS.md,
        alignItems: 'center',
        justifyContent: 'center',
      }}
      onMouseDown={() => {
        if (!activeCast(attachGen)) return;
        sendCast({ do: 'stop' });
      }}
    />
  );

  return (
    <UiEntity uiTransform={{ flexDirection: 'column', width: '100%' }}>
      <UiEntity
        uiTransform={{
          width: '100%',
          flexDirection: 'row',
          alignItems: 'center',
          justifyContent: 'space-between',
          margin: { bottom: SPACING.md },
        }}
      >
        <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center' }}>
          <UiEntity
            uiTransform={{ width: 6, height: 6, borderRadius: 3, margin: { right: 5 } }}
            uiBackground={{ color: COLORS.success }}
          />
          <Label
            value="Presenting"
            fontSize={TYPE.label}
            color={COLORS.success}
          />
        </UiEntity>
        {slides ? (
          <Label
            value={`Slide ${slides.slide + 1} of ${slides.count}`}
            fontSize={TYPE.label}
            color={COLORS.textSecondary}
          />
        ) : (
          stop
        )}
      </UiEntity>

      {slides && (
        <UiEntity uiTransform={{ flexDirection: 'row', alignItems: 'center', width: '100%' }}>
          <Button
            id="dcl_cast_prev"
            value="Prev"
            variant="secondary"
            fontSize={TYPE.body}
            color={COLORS.textTertiary}
            icon={iconUrl('arrowL')}
            iconTransform={{ ...PRESENTATION_ICON, margin: { right: 5 } }}
            iconBackground={{ color: COLORS.textTertiary }}
            uiTransform={PRESENTATION_CONTROL}
            onMouseDown={() => {
              if (!activeCast(attachGen)) return;
              sendCast({ do: 'slide', to: 'prev' });
            }}
          />
          <Button
            id="dcl_cast_next"
            value="Next"
            variant="secondary"
            fontSize={TYPE.body}
            color={COLORS.textTertiary}
            iconRight={iconUrl('arrowR')}
            iconRightTransform={{ ...PRESENTATION_ICON, margin: { left: 5 } }}
            iconRightBackground={{ color: COLORS.textTertiary }}
            uiTransform={PRESENTATION_CONTROL}
            onMouseDown={() => {
              if (!activeCast(attachGen)) return;
              sendCast({ do: 'slide', to: 'next' });
            }}
          />
          <Button
            id="dcl_cast_play"
            value={playing ? 'Pause video' : 'Play video'}
            variant="secondary"
            fontSize={TYPE.body}
            color={COLORS.textTertiary}
            disabled={!slides.videos}
            icon={iconUrl(playing ? 'pause' : 'play')}
            iconTransform={{ ...PRESENTATION_ICON, margin: { right: 5 } }}
            iconBackground={{ color: COLORS.textTertiary }}
            uiTransform={PRESENTATION_CONTROL}
            onMouseDown={() => {
              if (!activeCast(attachGen)) return;
              sendCast(playing ? { do: 'pause' } : { do: 'play', video: 0 });
            }}
          />
          {stop}
        </UiEntity>
      )}
    </UiEntity>
  );
}
