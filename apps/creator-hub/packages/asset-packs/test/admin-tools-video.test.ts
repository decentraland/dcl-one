import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine, TextAlignMode, YGUnit, components, type Entity, type IEngine } from '@dcl/ecs';
import ReactEcs, { createReactBasedUiSystem } from '@dcl/react-ecs';
import { copyToClipboard } from '~system/RestrictedActions';
import { getActiveVideoStreams } from '~system/CommsApi';
import { clearAdminConfig, setAdminConfig } from '../packs/smart_items/assets/admin_toolkit/config';
import {
  TabType,
  closeShowcase,
  selectVideoPlayer,
  selectVideoSubTab,
  state,
} from '../packs/smart_items/assets/admin_toolkit/panel';
import { COLORS } from '../packs/smart_items/assets/admin_toolkit/theme';
import { VideoControl } from '../packs/smart_items/assets/admin_toolkit/VideoControl';
import {
  SharePresentationModal,
  SpeakerShowcase,
} from '../packs/smart_items/assets/admin_toolkit/VideoDialogs';
import { TextField } from '../packs/smart_items/assets/admin_toolkit/controls';
import {
  groupTracksBySpeaker,
  selectedTrack,
} from '../packs/smart_items/assets/admin_toolkit/video';

// The Admin Tools' video tab. The exchange with the scene's server and the DCL Cast connection are
// stubs here; admin-tools-server.test.ts tests the exchange.

const mocks = vi.hoisted(() => ({
  setScreen: vi.fn(),
  // What the server says each screen shows. A write to the screen's component does not change it.
  src: new Map<unknown, string>(),
  // The section that put a screen's stream on it, where it isn't the one its address implies.
  source: new Map<unknown, string>(),
  cast: {
    // The Cast connection's state: undefined while it is not following the room.
    state: undefined as
      | undefined
      | { tag: 'following'; show: { tag: string }; write?: { of: string } },
    view: { tag: 'none', notice: '', error: '' } as Record<string, unknown>,
    refusal: '',
    sent: [] as unknown[],
    // What the tab asked to run when the Cast connection closes.
    closeHooks: [] as (() => void)[],
  },
}));

vi.mock('@dcl/sdk/ecs', () => vi.importActual('@dcl/ecs'));
vi.mock('@dcl/sdk/react-ecs', () => vi.importActual('@dcl/react-ecs'));
// The panel reads what a screen plays from the server's messages, not from the screen's component.
vi.mock('../packs/smart_items/assets/admin_toolkit/client', () => ({
  setScreen: mocks.setScreen,
  screenSrc: (screen: unknown) => mocks.src.get(screen),
  screenSource: (screen: unknown) => {
    const src = mocks.src.get(screen);
    if (!src) return undefined;
    if (mocks.source.has(screen)) return mocks.source.get(screen);
    return src.startsWith('livekit-video://') ? 'live' : 'video-url';
  },
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/cast', () => ({
  ASK: {
    revoke: { title: 'Revoke?', text: 'The stream stops.', label: 'Revoke', cmd: { do: 'revoke' } },
    reset: { title: 'Reset?', text: 'Streams stop.', label: 'Reset', cmd: { do: 'reset' } },
    room: { title: 'Reset room?', text: 'Links change.', label: 'Reset', cmd: { do: 'reset' } },
  },
  castGeneration: () => 1,
  castState: () => mocks.cast.state,
  activeCast: () => mocks.cast.state,
  keyView: () => mocks.cast.view,
  refusal: () => mocks.cast.refusal,
  onCastClose: (fn: () => void) => {
    mocks.cast.closeHooks.push(fn);
    return () => undefined;
  },
  sendCast: (cmd: unknown) => {
    mocks.cast.sent.push(cmd);
    if (mocks.cast.state && (cmd as { do: string }).do === 'present') {
      mocks.cast.state = { ...mocks.cast.state, write: { of: 'present' } };
    }
  },
}));
// The tests' `~system/*` modules are one stub file, so this mock is also `~system/CommsApi`.
vi.mock('~system/RestrictedActions', async original => ({
  ...(await original<object>()),
  getActiveVideoStreams: vi.fn(),
  copyToClipboard: vi.fn(),
  openExternalUrl: vi.fn(),
}));

const RUNNING_URL = 'https://example.com/live/running.m3u8';
const OTHER_URL = 'https://example.com/live/other.m3u8';
const STREAM = 'livekit-video://current-stream';

const plain = (text: string) => text.replace(/<\/?b>/g, '');

/**
 * Renders `element` with the installed react-ecs renderer on a fresh engine with `screens` listed
 * in the item's Video settings, and reads back what a player would see.
 */
function render(
  element: (engine: IEngine) => ReactEcs.JSX.Element,
  screens: { src: string }[] = [],
) {
  const engine: IEngine = Engine();
  const VideoPlayer = components.VideoPlayer(engine);
  const UiText = components.UiText(engine);
  const UiTransform = components.UiTransform(engine);
  const UiInput = components.UiInput(engine);
  const UiInputResult = components.UiInputResult(engine);
  const UiBackground = components.UiBackground(engine);
  mocks.src.clear();
  mocks.source.clear();
  const screenEntities = screens.map(({ src }) => {
    const screen = engine.addEntity();
    VideoPlayer.create(screen, { src, playing: true });
    mocks.src.set(screen, src);
    return screen;
  });
  setAdminConfig(
    {
      videoControl: {
        isEnabled: true,
        disableVideoPlayersSound: false,
        showAuthorOnVideoPlayers: false,
        linkAllVideoPlayers: false,
        videoPlayers: screenEntities.map((entity, i) => ({ entity, customName: `Screen ${i}` })),
      },
    } as never,
    ITEM,
  );

  // Pointer clicks reach the UI through the pointer events system; keep the callbacks so tests can
  // press a control the way the renderer would.
  const pointerDown = new Map<Entity, () => void>();
  const pointer = new Proxy(
    {
      onPointerDown: ({ entity }: { entity: Entity }, cb: () => void) =>
        pointerDown.set(entity, cb),
      removeOnPointerDown: (entity: Entity) => pointerDown.delete(entity),
    },
    { get: (target, key) => target[key as keyof typeof target] ?? (() => undefined) },
  );
  const ui = createReactBasedUiSystem(engine, pointer as never);
  ui.setUiRenderer(() => element(engine));

  const texts = () => Array.from(engine.getEntitiesWith(UiText), ([, text]) => plain(text.value));
  const inputs = () => Array.from(engine.getEntitiesWith(UiInput));
  const labelled = (label: string) => {
    for (const [entity, text] of engine.getEntitiesWith(UiText)) {
      if (plain(text.value) === label) return { entity, color: text.color };
    }
    return undefined;
  };
  return {
    engine,
    ui,
    screenEntities,
    texts,
    inputs,
    background: (entity: Entity) => UiBackground.getOrNull(entity),
    transform: (entity: Entity) => UiTransform.get(entity),
    /** Whether the control with this label is drawn enabled. */
    enabled: (label: string) =>
      JSON.stringify(labelled(label)?.color) !== JSON.stringify(COLORS.textDisabled),
    async frames(count = 3) {
      for (let i = 0; i < count; i++) await engine.update(1);
    },
    press(label: string) {
      let at = labelled(label)?.entity;
      while (at !== undefined && !pointerDown.has(at)) at = UiTransform.getOrNull(at)?.parent;
      if (at === undefined) throw new Error(`nothing to press: ${label}`);
      pointerDown.get(at)!();
    },
    type(value: string) {
      const [[input]] = inputs();
      // The renderer reports typed text as a UiInputResult change on the input entity.
      (
        UiInputResult as unknown as { __onChangeCallbacks: (e: Entity, v: unknown) => void }
      ).__onChangeCallbacks(input, { value, isSubmit: false });
    },
    setSource(index: number, src: string) {
      mocks.src.set(screenEntities[index], src);
      VideoPlayer.getMutable(screenEntities[index]).src = src;
    },
    // A visitor's write reaches the screen's component only.
    inject(index: number, src: string) {
      VideoPlayer.getMutable(screenEntities[index]).src = src;
    },
  };
}

const ITEM = 512 as Entity;
let panel: ReturnType<typeof render> | undefined;

function resetPanelState() {
  state.videoControl.selectedVideoPlayer = undefined;
  state.videoControl.selectedTab = undefined;
  state.videoControl.ask = undefined;
  state.videoControl.urlEdited = false;
  state.videoControl.keyShown = undefined;
  state.panelOpen = true;
  state.activeTab = TabType.VIDEO_CONTROL;
  state.videoControl.participants = [];
  closeShowcase();
}

beforeEach(() => {
  resetPanelState();
  mocks.setScreen.mockReset();
  mocks.cast.state = undefined;
  mocks.cast.view = { tag: 'none', notice: '', error: '' };
  mocks.cast.refusal = '';
  mocks.cast.sent.length = 0;
  vi.mocked(copyToClipboard).mockClear();
});

afterEach(() => {
  panel?.ui.destroy();
  panel = undefined;
  clearAdminConfig(ITEM);
});

const tab = (screens: { src: string }[]) =>
  render(engine => ReactEcs.createElement(VideoControl, { engine }), screens);

describe('the text field', () => {
  async function field(props: Partial<Parameters<typeof TextField>[0]> = {}) {
    panel = render(() =>
      ReactEcs.createElement(TextField, {
        value: '',
        placeholder: 'Paste your video URL',
        onChange: () => undefined,
        ...props,
      }),
    );
    await panel.frames(1);
    const [[entity, input]] = panel.inputs();
    return { entity, input, transform: panel.transform(entity) };
  }

  // The Unity explorer drew no typed text or placeholder in an Input only one line high centred in
  // a frame, so the Input itself is the whole bordered 40 px box with its text on the left.
  it('should draw the Input as the whole 40 px box with its text centred on the left', async () => {
    const { entity, input, transform } = await field();
    expect(transform.height).toBe(40);
    expect(transform.heightUnit).toBe(YGUnit.YGU_POINT);
    expect(input.textAlign).toBe(TextAlignMode.TAM_MIDDLE_LEFT);
    expect(input.placeholder).toBe('Paste your video URL');
    expect(transform.borderTopWidth).toBe(1);
    expect(transform.borderBottomColor).toEqual(COLORS.inputBorder);
    expect(panel!.background(entity)?.color).toEqual(COLORS.inputBackground);
    // No frame around it draws the box instead.
    expect(panel!.background(transform.parent as Entity)).toBeNull();
  });

  it('should draw the danger border when the text is refused', async () => {
    const { transform } = await field({ invalid: true });
    expect(transform.borderTopColor).toEqual(COLORS.danger);
  });

  it("should apply the caller's layout to the Input and keep its height", async () => {
    const { transform } = await field({ uiTransform: { width: '100%' } });
    expect(transform.width).toBe(100);
    expect(transform.widthUnit).toBe(YGUnit.YGU_PERCENT);
    expect(transform.height).toBe(40);
  });
});

describe('when an admin opens the video tab', () => {
  describe('and the screen plays a video URL', () => {
    beforeEach(async () => {
      panel = tab([{ src: RUNNING_URL }]);
      await panel.frames();
    });

    it('should open the URL section with the URL in a 40 px field and offer Deactivate', () => {
      expect(state.videoControl.selectedTab).toBe('video-url');
      const [[entity, input]] = panel!.inputs();
      expect(input.value).toBe(RUNNING_URL);
      expect(panel!.transform(entity).height).toBe(40);
      expect(panel!.enabled('Deactivate')).toBe(true);
    });

    it('should still offer Deactivate after a round trip through the other sources', async () => {
      selectVideoSubTab('dcl-cast');
      await panel!.frames();
      selectVideoSubTab('video-url');
      await panel!.frames();
      expect(panel!.inputs()[0][1].value).toBe(RUNNING_URL);

      panel!.press('Deactivate');
      expect(mocks.setScreen).toHaveBeenCalledTimes(1);
      expect(mocks.setScreen).toHaveBeenCalledWith(panel!.screenEntities[0], {
        src: '',
        playing: true,
      });
    });

    it('should offer Update for another URL and send that URL', async () => {
      panel!.type(OTHER_URL);
      await panel!.frames();
      panel!.press('Update');
      expect(mocks.setScreen).toHaveBeenCalledWith(panel!.screenEntities[0], {
        src: OTHER_URL,
        playing: true,
      });
    });

    it('should not send something that is not a video URL', async () => {
      panel!.type('not a url');
      await panel!.frames();
      expect(panel!.enabled('Update')).toBe(false);
      panel!.press('Update');
      expect(mocks.setScreen).not.toHaveBeenCalled();
    });

    it('should keep the URL that the admins put on the screen when a visitor writes another', async () => {
      panel!.inject(0, OTHER_URL);
      await panel!.frames();
      expect(panel!.inputs()[0][1].value).toBe(RUNNING_URL);
      expect(panel!.enabled('Deactivate')).toBe(true);
    });

    it('should go to the section of the source that another admin activates', async () => {
      panel!.setSource(0, STREAM);
      await panel!.frames();
      expect(state.videoControl.selectedTab).toBe('live');
    });

    it('should send play, pause, restart and the volume to the screen', async () => {
      panel!.press('Play');
      panel!.press('Pause');
      panel!.press('Restart');
      expect(mocks.setScreen.mock.calls.map(([, props]) => props)).toEqual([
        { playing: true },
        { playing: false },
        { restart: true },
      ]);
      expect(panel!.texts()).toContain('100%');
    });
  });

  describe('and the screen plays nothing', () => {
    beforeEach(async () => {
      panel = tab([{ src: '' }]);
      await panel.frames();
      selectVideoSubTab('video-url');
      await panel.frames();
    });

    it('should start with an empty field and a disabled Activate', () => {
      expect(panel!.inputs()[0][1].value).toBe('');
      expect(panel!.enabled('Activate')).toBe(false);
      expect(panel!.enabled('Play')).toBe(false);
    });

    it('should activate a typed video URL', async () => {
      panel!.type(OTHER_URL);
      await panel!.frames();
      panel!.press('Activate');
      expect(mocks.setScreen).toHaveBeenCalledWith(panel!.screenEntities[0], {
        src: OTHER_URL,
        playing: true,
      });
    });
  });

  describe('and the scene has more than one screen', () => {
    it("should load the selected screen's URL and deactivate only that screen", async () => {
      panel = tab([{ src: RUNNING_URL }, { src: OTHER_URL }]);
      await panel.frames();
      selectVideoPlayer(1);
      await panel.frames();
      expect(panel.inputs()[0][1].value).toBe(OTHER_URL);

      panel.press('Deactivate');
      expect(mocks.setScreen).toHaveBeenCalledTimes(1);
      expect(mocks.setScreen).toHaveBeenCalledWith(panel.screenEntities[1], {
        src: '',
        playing: true,
      });
    });
  });
});

describe('the Stream section', () => {
  beforeEach(async () => {
    mocks.cast.state = { tag: 'following', show: { tag: 'none' } };
    panel = tab([{ src: '' }]);
    await panel.frames();
    selectVideoSubTab('live');
  });

  it('should ask for a stream key when the place has none', async () => {
    await panel!.frames();
    panel!.press('Get Stream Key');
    expect(mocks.cast.sent).toEqual([{ do: 'generate' }]);
  });

  describe('when the place has a key', () => {
    const KEY = { key: 'KEY-1', url: 'rtmp://node.test:1935/x' };

    beforeEach(async () => {
      mocks.cast.view = {
        tag: 'key',
        key: KEY,
        expires: '4 days',
        soon: false,
        notice: '',
        error: '',
      };
      mocks.cast.state = {
        tag: 'following',
        show: { tag: 'none' },
        key: { key: KEY },
      } as never;
      await panel!.frames();
    });

    it('should show the RTMP server and hide the key', () => {
      const texts = panel!.texts();
      expect(texts).toContain(KEY.url);
      expect(texts).not.toContain(KEY.key);
      expect(texts).toContain('Stream expires in 4 days');
    });

    it('should copy the server of the key it holds', async () => {
      panel!.press('Copy');
      expect(copyToClipboard).toHaveBeenCalledWith({ text: KEY.url });
      await panel!.frames(1);
      expect(panel!.texts()).toContain('Copied');
    });

    it('should put the stream on the screen', () => {
      panel!.press('Activate');
      expect(mocks.setScreen).toHaveBeenCalledWith(panel!.screenEntities[0], {
        src: STREAM,
        playing: true,
        source: 'live',
      });
    });

    it('should ask before it revokes the key, then send one revoke', async () => {
      panel!.press('Revoke stream key');
      await panel!.frames();
      expect(panel!.texts()).toContain('Revoke?');
      expect(mocks.cast.sent).toEqual([]);
      panel!.press('Revoke');
      expect(mocks.cast.sent).toEqual([{ do: 'revoke' }]);
    });
  });
});

describe('the Share presentation dialog', () => {
  const onClose = vi.fn();

  beforeEach(async () => {
    onClose.mockReset();
    mocks.cast.state = { tag: 'following', show: { tag: 'none' } };
    panel = render(() => ReactEcs.createElement(SharePresentationModal, { onClose }));
    await panel.frames();
  });

  it('should draw its URL field as the whole 40 px box', () => {
    const [[entity, input]] = panel!.inputs();
    expect(panel!.transform(entity).height).toBe(40);
    expect(input.textAlign).toBe(TextAlignMode.TAM_MIDDLE_LEFT);
    expect(input.placeholder).toBe('https://example.com/slides.pdf');
  });

  it('should refuse an empty URL', async () => {
    panel!.press('Share');
    await panel!.frames();
    expect(panel!.texts()).toContain('Please enter a URL');
    expect(mocks.cast.sent).toEqual([]);
  });

  it('should send the typed file and close once the request settles', async () => {
    panel!.type(' https://example.com/deck.pdf ');
    await panel!.frames();
    panel!.press('Share');
    expect(mocks.cast.sent).toEqual([{ do: 'present', file: 'https://example.com/deck.pdf' }]);
    await panel!.frames();
    expect(panel!.texts()).toContain('Sharing...');
    expect(onClose).not.toHaveBeenCalled();

    mocks.cast.state = { tag: 'following', show: { tag: 'showing' } };
    await panel!.frames();
    expect(onClose).toHaveBeenCalled();
  });

  it('should stay open with the refusal', async () => {
    panel!.type('https://example.com/deck.pdf');
    await panel!.frames();
    panel!.press('Share');
    mocks.cast.state = { tag: 'following', show: { tag: 'none' } };
    mocks.cast.refusal = 'The file could not be read';
    await panel!.frames();
    expect(panel!.texts()).toContain('The file could not be read');
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('the speakers dialog', () => {
  const tracks = [
    {
      sid: 'livekit-video://TR_CAM',
      identity: 'ana',
      sourceType: 1,
      name: 'Ana',
      customName: 'Ana - Camera',
    },
    {
      sid: 'livekit-video://TR_SCREEN',
      identity: 'ana',
      sourceType: 2,
      name: 'Ana',
      customName: 'Ana - Screen',
    },
    {
      sid: 'livekit-video://TR_BOT',
      identity: 'bot',
      sourceType: 3,
      name: 'presentation-bot:1',
      customName: 'Presentation - Presentation',
    },
  ];
  const onSelectTrack = vi.fn();
  const onSetDefault = vi.fn();

  function speakers(activeTrackSid: string | undefined) {
    return render(() =>
      ReactEcs.createElement(SpeakerShowcase, {
        participants: groupTracksBySpeaker(tracks),
        activeTrackSid,
        onSelectTrack,
        onSetDefault,
        onClose: () => undefined,
      }),
    );
  }

  beforeEach(() => {
    onSelectTrack.mockReset();
    onSetDefault.mockReset();
  });

  it('should list each speaker once and the presentation by its name', async () => {
    panel = speakers(undefined);
    await panel.frames();
    const texts = panel.texts();
    expect(texts).toContain('(2 Speakers)');
    expect(texts.filter(text => text === 'Ana')).toHaveLength(1);
    expect(texts).toContain('Presentation');
  });

  it('should show the automatic showcase as on while no track is picked', async () => {
    panel = speakers(undefined);
    await panel.frames();
    expect(panel.texts()).toContain('Active');
    panel.press('Active');
    expect(onSetDefault).not.toHaveBeenCalled();
  });

  it('should turn the automatic showcase on, and show the presentation picked', async () => {
    panel = speakers('livekit-video://TR_BOT');
    await panel.frames();
    panel.press('Turn On');
    expect(onSetDefault).toHaveBeenCalledTimes(1);
    expect(panel.texts()).toContain('Active');
  });

  it('should show the presentation of a speaker on the screen when picked', async () => {
    panel = speakers(undefined);
    await panel.frames();
    panel.press('Activate');
    expect(onSelectTrack).toHaveBeenCalledWith(tracks[2]);
  });
});

describe('the track that the speakers dialog marks', () => {
  it("should be the speaker's track that the selected screen plays, and none for the room", async () => {
    panel = tab([{ src: 'livekit-video://TR_SCREEN' }]);
    expect(selectedTrack(panel.engine)).toBe('livekit-video://TR_SCREEN');
    panel.setSource(0, STREAM);
    expect(selectedTrack(panel.engine)).toBeUndefined();
  });
});

describe('the DCL Cast room section', () => {
  const LINKS = { stream: 'https://cast.example/s/speak', watch: 'https://cast.example/w/watch' };
  const KEY = { key: 'KEY-1', url: 'rtmp://node.test:1935/x', links: LINKS };

  /** Opens the Cast room section of a screen that plays the room, or `src`. */
  async function castTab(src = STREAM) {
    panel = tab([{ src }]);
    if (src) mocks.source.set(panel.screenEntities[0], 'dcl-cast');
    await panel.frames();
    selectVideoSubTab('dcl-cast');
    await panel.frames();
  }

  function holdLinks(show: Record<string, unknown> = { tag: 'none' }) {
    mocks.cast.view = {
      tag: 'key',
      key: KEY,
      expires: '2 days',
      soon: false,
      notice: '',
      error: '',
    };
    mocks.cast.state = { tag: 'following', show, key: { key: KEY } } as never;
  }

  it('should ask for Cast links when the place has none', async () => {
    mocks.cast.state = { tag: 'following', show: { tag: 'none' } };
    await castTab('');
    panel!.press('Get Cast links');
    expect(mocks.cast.sent).toEqual([{ do: 'link' }]);
  });

  describe('when the place has links', () => {
    beforeEach(async () => {
      holdLinks();
      await castTab();
    });

    it('should say when the links expire and copy the speaker link it holds', () => {
      expect(panel!.texts()).toContain('Expires in 2 days');
      panel!.press('Copy');
      expect(copyToClipboard).toHaveBeenCalledWith({ text: LINKS.stream });
    });

    it('should take the room off the screen that plays it', () => {
      panel!.press('Deactivate room');
      expect(mocks.setScreen).toHaveBeenCalledWith(panel!.screenEntities[0], {
        src: '',
        playing: true,
        source: 'dcl-cast',
      });
    });

    it('should ask before it resets the room, then send one reset', async () => {
      panel!.press('Reset room');
      await panel!.frames();
      expect(panel!.texts()).toContain('Reset room?');
      expect(mocks.cast.sent).toEqual([]);
      panel!.press('Reset');
      expect(mocks.cast.sent).toEqual([{ do: 'reset' }]);
    });

    it('should open Share presentation', async () => {
      panel!.press('Share presentation');
      expect(state.videoControl.sharePresentation).toBeDefined();
    });
  });

  it('should put the room on a screen that plays something else', async () => {
    holdLinks();
    await castTab('');
    panel!.press('Activate room');
    expect(mocks.setScreen).toHaveBeenCalledWith(panel!.screenEntities[0], {
      src: STREAM,
      playing: true,
      source: 'dcl-cast',
    });
  });

  describe('while a presentation shows its slides', () => {
    beforeEach(async () => {
      holdLinks({ tag: 'showing', slides: { slide: 1, count: 5, videos: 1, video: 'idle' } });
      await castTab();
    });

    it('should show the slide and send the slide controls', () => {
      expect(panel!.texts()).toContain('Presenting');
      expect(panel!.texts()).toContain('Slide 2 of 5');
      panel!.press('Next');
      panel!.press('Prev');
      panel!.press('Play video');
      expect(mocks.cast.sent).toEqual([
        { do: 'slide', to: 'next' },
        { do: 'slide', to: 'prev' },
        { do: 'play', video: 0 },
      ]);
    });

    it('should offer Pause while the video plays', async () => {
      holdLinks({ tag: 'showing', slides: { slide: 0, count: 5, videos: 1, video: 'playing' } });
      await panel!.frames();
      panel!.press('Pause video');
      expect(mocks.cast.sent).toEqual([{ do: 'pause' }]);
    });
  });

  describe('when an admin opens the speakers', () => {
    const streams = [
      { trackSid: 'TR_cam', identity: '0xspeaker', sourceType: 1, name: 'Speaker' },
      { trackSid: 'TR_screen', identity: '0xspeaker', sourceType: 2, name: 'Speaker' },
      { trackSid: 'TR_bot', identity: '0xbot', sourceType: 3, name: 'presentation-bot-1' },
    ];

    beforeEach(async () => {
      vi.mocked(getActiveVideoStreams).mockResolvedValue({ streams } as never);
      holdLinks();
      await castTab();
      panel!.press('Speakers');
      await panel!.frames();
    });

    afterEach(() => state.videoControl.showcase?.onClose());

    it("should list the room's speakers with their tracks", () => {
      expect(state.videoControl.showcase).toBeDefined();
      expect(state.videoControl.participants).toEqual([
        expect.objectContaining({
          identity: '0xspeaker',
          tracks: [
            expect.objectContaining({ sid: 'TR_cam', customName: 'Speaker - Camera' }),
            expect.objectContaining({ sid: 'TR_screen', customName: 'Speaker - Screen' }),
          ],
        }),
        expect.objectContaining({
          identity: '0xbot',
          tracks: [expect.objectContaining({ customName: 'Presentation - Presentation' })],
        }),
      ]);
    });

    it('should put the picked track on the screen, or the automatic showcase back', () => {
      const { onSelectTrack, onSetDefault } = state.videoControl.showcase!;
      onSelectTrack(state.videoControl.participants[0].tracks[1] as never);
      onSetDefault();
      expect(mocks.setScreen.mock.calls).toEqual([
        [panel!.screenEntities[0], { src: 'TR_screen', playing: true, source: 'dcl-cast' }],
        [panel!.screenEntities[0], { src: STREAM, playing: true, source: 'dcl-cast' }],
      ]);
    });

    it('should close the list', () => {
      state.videoControl.showcase!.onClose();
      expect(state.videoControl.showcase).toBeUndefined();
    });

    /** How many times the list is read in this many seconds. */
    async function readsIn(seconds: number) {
      vi.mocked(getActiveVideoStreams).mockClear();
      await panel!.frames(seconds);
      return vi.mocked(getActiveVideoStreams).mock.calls.length;
    }

    it('should read the list again every second, and stop when the admin closes it', async () => {
      expect(await readsIn(4)).toBe(4);
      const removed = vi.spyOn(panel!.engine, 'removeSystem');
      state.videoControl.showcase!.onClose();
      expect(removed.mock.results).toEqual([{ type: 'return', value: true }]);
      expect(await readsIn(4)).toBe(0);
    });

    it('should stop reading the list when the Cast connection closes', async () => {
      expect(await readsIn(2)).toBe(2);
      const removed = vi.spyOn(panel!.engine, 'removeSystem');
      mocks.cast.closeHooks.forEach(close => close());
      expect(removed.mock.results).toEqual([{ type: 'return', value: true }]);
      expect(await readsIn(4)).toBe(0);
    });

    it('should give up a read that never ends after 5 seconds, and read again', async () => {
      const before = state.videoControl.participants;
      vi.mocked(getActiveVideoStreams).mockReturnValue(new Promise(() => undefined) as never);
      expect(await readsIn(4)).toBe(1);
      expect(state.videoControl.participants).toBe(before);
      vi.mocked(getActiveVideoStreams).mockResolvedValue({ streams: [streams[0]] } as never);
      expect(await readsIn(5)).toBeGreaterThan(0);
      expect(state.videoControl.participants).toHaveLength(1);
    });
  });
});

describe('the speaker showcase dialog', () => {
  const track = (sid: string, sourceType: number) => ({
    sid,
    identity: `0x${sid}`,
    sourceType,
    name: sid,
    customName: `${sid} - Camera`,
  });
  const speakers = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      name: `Speaker ${i + 1}`,
      identity: `0x${i}`,
      tracks: [track(`TR_${i + 1}`, 1)],
    }));
  const bot = { name: 'presentation-bot-1', identity: '0xbot', tracks: [track('TR_bot', 3)] };

  function showcase(count: number, activeTrackSid?: string, extra: (typeof bot)[] = []) {
    const handlers = { onSelectTrack: vi.fn(), onSetDefault: vi.fn(), onClose: vi.fn() };
    panel = render(() =>
      ReactEcs.createElement(SpeakerShowcase, {
        participants: [...speakers(count), ...extra],
        activeTrackSid,
        ...handlers,
      }),
    );
    return handlers;
  }

  it('should say when nobody streams', async () => {
    showcase(0);
    await panel!.frames();
    expect(panel!.texts()).toContain('No current active participants in the Cast');
  });

  it('should feature the presentation, and turn the automatic showcase back on', async () => {
    const { onSelectTrack, onSetDefault } = showcase(1, 'TR_1', [bot]);
    await panel!.frames();
    expect(panel!.texts()).toContain('Presentation');
    panel!.press('Turn On');
    expect(onSetDefault).toHaveBeenCalledOnce();
    panel!.press('Activate');
    expect(onSelectTrack).toHaveBeenCalledWith(expect.objectContaining({ sid: 'TR_bot' }));
  });

  it('should mark the automatic showcase active while no track is picked', async () => {
    const { onSetDefault } = showcase(1);
    await panel!.frames();
    expect(panel!.texts()).not.toContain('Turn On');
    panel!.press('Active');
    expect(onSetDefault).not.toHaveBeenCalled();
  });

  it('should show ten speakers a page', async () => {
    showcase(12);
    await panel!.frames();
    expect(panel!.texts()).toContain('Page 1/2');
    expect(panel!.texts()).toContain('Speaker 10');
    expect(panel!.texts()).not.toContain('Speaker 11');
    panel!.press('Next');
    await panel!.frames();
    expect(panel!.texts()).toContain('Page 2/2');
    expect(panel!.texts()).toContain('Speaker 12');
  });
});
