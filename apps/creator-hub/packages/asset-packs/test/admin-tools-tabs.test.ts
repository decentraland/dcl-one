import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine, components, type Entity, type IEngine } from '@dcl/ecs';
import ReactEcs, { createReactBasedUiSystem } from '@dcl/react-ecs';
import { state } from '../src/admin-toolkit-ui/store';
import { COLORS } from '../src/admin-toolkit-ui/theme';
import { ModerationControl } from '../packs/smart_items/assets/admin_toolkit/ModerationControl';
import { TextAnnouncementsControl } from '../packs/smart_items/assets/admin_toolkit/Announcements';
import {
  actionPickerState,
  resolveSelectedAction,
} from '../packs/smart_items/assets/admin_toolkit/SmartItemsControl';
import {
  TRY_AGAIN,
  parseTarget,
  type SceneAdmin,
} from '../packs/smart_items/assets/admin_toolkit/moderation';

// The Admin Tools item draws its moderation, smart items and announcements tabs itself. It reaches
// @dcl/asset-packs for the panel's theme and state, its actions, the admin message bus and the calls
// to the comms gatekeeper; here the theme, state and actions are the package's sources, and the bus
// and the gatekeeper calls are stubs.

const mocks = vi.hoisted(() => ({
  postSceneAdmin: vi.fn(),
  postSceneBan: vi.fn(),
  deleteSceneAdmin: vi.fn(),
  deleteSceneBan: vi.fn(),
  fetchAndSyncSceneAdmins: vi.fn(),
  fetchSceneBans: vi.fn(),
  emitSetAnnouncement: vi.fn(),
  emitClearAnnouncement: vi.fn(),
}));

vi.mock('@dcl/sdk/ecs', () => vi.importActual('@dcl/ecs'));
vi.mock('@dcl/sdk/react-ecs', () => vi.importActual('@dcl/react-ecs'));
vi.mock('@dcl/asset-packs/dist/admin-toolkit-ui/panel-api', async () => ({
  ...(await import('../src/admin-toolkit-ui/theme')),
  ...(await import('../src/admin-toolkit-ui/Primitives')),
  state: (await import('../src/admin-toolkit-ui/store')).state,
  getContentUrl: () => 'https://content.example',
  getSmartItems: () => [],
}));
vi.mock(
  '@dcl/asset-packs/dist/admin-toolkit-ui/actions',
  () => import('../src/admin-toolkit-ui/actions'),
);
vi.mock('@dcl/asset-packs/dist/definitions', () => import('../src/definitions'));
vi.mock('@dcl/asset-packs/dist/admin-toolkit-ui/index', () => ({
  fetchAndSyncSceneAdmins: mocks.fetchAndSyncSceneAdmins,
  fetchSceneBans: mocks.fetchSceneBans,
}));
vi.mock('@dcl/asset-packs/dist/admin-toolkit-ui/ModerationControl/api', () => ({
  postSceneAdmin: mocks.postSceneAdmin,
  postSceneBan: mocks.postSceneBan,
  deleteSceneAdmin: mocks.deleteSceneAdmin,
  deleteSceneBan: mocks.deleteSceneBan,
}));
vi.mock('@dcl/asset-packs/dist/admin-toolkit-ui/admin-message-bus', () => ({
  getAdminMessageBus: () => ({
    emitSetAnnouncement: mocks.emitSetAnnouncement,
    emitClearAnnouncement: mocks.emitClearAnnouncement,
  }),
}));

const ADMIN = `0x${'a'.repeat(40)}`;
const NEWCOMER = `0x${'b'.repeat(40)}`;
const ADMINS: SceneAdmin[] = [{ name: 'Alice', address: ADMIN, canBeRemoved: true }];

const plain = (text: string) => text.replace(/<\/?b>/g, '');
// The gatekeeper's error, as the package's signed fetch returns it: the response's body.
const refusal = (error: string) => [JSON.stringify({ error }), null];

/** Renders `element` on a fresh engine, and reads back what a player would see. */
function render(element: (engine: IEngine) => ReactEcs.JSX.Element) {
  const engine: IEngine = Engine();
  const UiText = components.UiText(engine);
  const UiTransform = components.UiTransform(engine);
  const UiInput = components.UiInput(engine);
  const UiInputResult = components.UiInputResult(engine);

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
  const find = (match: (text: string) => boolean) => {
    for (const [entity, text] of engine.getEntitiesWith(UiText)) {
      if (match(plain(text.value))) return { entity, color: text.color };
    }
    return undefined;
  };
  return {
    ui,
    texts,
    /** The color of the first text that contains `part`. */
    colorOf: (part: string) => find(text => text.includes(part))?.color,
    async frames(count = 3) {
      for (let i = 0; i < count; i++) await engine.update(1);
    },
    press(label: string) {
      let at = find(text => text === label)?.entity;
      while (at !== undefined && !pointerDown.has(at)) at = UiTransform.getOrNull(at)?.parent;
      if (at === undefined) throw new Error(`nothing to press: ${label}`);
      pointerDown.get(at)!();
    },
    /** Types into the `index`th text field. */
    type(value: string, index = 0) {
      const input = Array.from(engine.getEntitiesWith(UiInput))[index][0];
      (
        UiInputResult as unknown as { __onChangeCallbacks: (e: Entity, v: unknown) => void }
      ).__onChangeCallbacks(input, { value, isSubmit: false });
    },
  };
}

let panel: ReturnType<typeof render> | undefined;

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.postSceneAdmin.mockResolvedValue([null, {}]);
  mocks.postSceneBan.mockResolvedValue([null, {}]);
  state.textAnnouncementControl.text = '';
});

afterEach(() => {
  panel?.ui.destroy();
  panel = undefined;
});

describe('the moderation tab', () => {
  const tab = () =>
    render(() => ReactEcs.createElement(ModerationControl, { sceneAdmins: ADMINS }));

  async function addAdmin(typed: string) {
    panel = tab();
    await panel.frames();
    panel.type(typed);
    await panel.frames();
    panel.press('Add');
    await panel.frames();
  }

  describe('when an admin adds someone who is already an admin', () => {
    it('should say so without asking the gatekeeper, whatever the case of the address', async () => {
      await addAdmin(ADMIN.toUpperCase().replace('0X', '0x'));
      expect(mocks.postSceneAdmin).not.toHaveBeenCalled();
      expect(panel!.texts()).toContain('0xAAAA...AAAA is already an admin of this scene.');
      expect(panel!.colorOf('already an admin')).toEqual(COLORS.danger);
    });

    it('should know them by their NAME too', async () => {
      await addAdmin('alice');
      expect(mocks.postSceneAdmin).not.toHaveBeenCalled();
      expect(panel!.texts()).toContain('alice is already an admin of this scene.');
    });

    it('should say so when the gatekeeper refuses one the panel does not list yet', async () => {
      mocks.postSceneAdmin.mockResolvedValue(refusal('Cannot add this address as an admin'));
      await addAdmin(NEWCOMER);
      expect(panel!.texts()).toContain('0xbbbb...bbbb is already an admin of this scene.');
    });
  });

  it('should confirm a new admin in green and refresh the admin list', async () => {
    await addAdmin(NEWCOMER);
    expect(mocks.postSceneAdmin).toHaveBeenCalledWith({ admin: NEWCOMER });
    expect(mocks.fetchAndSyncSceneAdmins).toHaveBeenCalledOnce();
    expect(panel!.texts()).toContain('0xbbbb...bbbb is now an admin of this scene.');
    expect(panel!.colorOf('is now an admin')).toEqual(COLORS.success);
  });

  it('should send a NAME as a name', async () => {
    await addAdmin('bob');
    expect(mocks.postSceneAdmin).toHaveBeenCalledWith({ name: 'bob' });
  });

  it('should ask to unban a banned user before they become an admin', async () => {
    mocks.postSceneAdmin.mockResolvedValue(refusal('Cannot add a banned address as an admin'));
    await addAdmin(NEWCOMER);
    expect(panel!.texts()).toContain('0xbbbb...bbbb is banned from this scene. Unban them first.');
  });

  it('should say when nobody owns the NAME', async () => {
    mocks.postSceneAdmin.mockResolvedValue(refusal('Name owner not found'));
    await addAdmin('nobody');
    expect(panel!.texts()).toContain('Nobody owns the NAME nobody.');
  });

  it('should keep the general message for any other refusal', async () => {
    mocks.postSceneAdmin.mockResolvedValue(['Internal Server Error', null]);
    await addAdmin(NEWCOMER);
    expect(panel!.texts()).toContain(TRY_AGAIN);
    expect(mocks.fetchAndSyncSceneAdmins).not.toHaveBeenCalled();
  });

  it('should not ban an admin', async () => {
    panel = tab();
    await panel.frames();
    panel.type('Alice', 1);
    await panel.frames();
    panel.press('Ban');
    await panel.frames();
    expect(mocks.postSceneBan).not.toHaveBeenCalled();
    expect(panel.texts()).toContain(
      'Admin users cannot be banned. Remove them from the Admin list first.',
    );
  });

  it('should say why the gatekeeper refuses a ban', async () => {
    mocks.postSceneBan.mockResolvedValue(refusal('Cannot ban this address'));
    panel = tab();
    await panel.frames();
    panel.type(NEWCOMER, 1);
    await panel.frames();
    panel.press('Ban');
    await panel.frames();
    expect(mocks.postSceneBan).toHaveBeenCalledWith({ banned_address: NEWCOMER });
    expect(panel.texts()).toContain(
      "0xbbbb...bbbb has permissions on this scene and can't be banned.",
    );
  });
});

describe('what an admin types in a moderation field', () => {
  it('should be refused when it is too short', () => {
    expect(parseTarget(' ab ')).toEqual({ error: 'Provide a valid address or NAME' });
  });

  it('should be a NAME up to 15 characters', () => {
    expect(parseTarget('somebody')).toEqual({ target: { name: 'somebody' } });
  });

  it('should be refused when it is longer than a NAME and not an address', () => {
    expect(parseTarget('0x-not-an-address-at-all')).toEqual({
      error: 'Provide a valid address format',
    });
  });
});

describe('the smart items tab', () => {
  const actions = [{ name: 'open' }, { name: 'close' }];

  it("should show the admin's pick, then the item's default, then its first action", () => {
    expect(resolveSelectedAction(actions, 'close', 'open')).toEqual({
      index: 1,
      action: actions[1],
    });
    expect(resolveSelectedAction(actions, undefined, 'close').index).toBe(1);
    expect(resolveSelectedAction(actions, 'gone', 'also gone').index).toBe(0);
    expect(resolveSelectedAction([], 'open', 'open')).toEqual({ index: -1, action: undefined });
  });

  it('should disable the action picker until an item with actions is picked', () => {
    expect(actionPickerState(false, 0)).toEqual({ disabled: true, emptyLabel: 'Select action' });
    expect(actionPickerState(true, 0)).toEqual({
      disabled: true,
      emptyLabel: 'This item has no actions',
    });
    expect(actionPickerState(true, 2).disabled).toBe(false);
  });
});

describe('the text announcements tab', () => {
  it('should share at most 90 characters, signed with the admin name', async () => {
    panel = render(() =>
      ReactEcs.createElement(TextAnnouncementsControl, {
        player: { name: 'Alice' } as never,
      }),
    );
    await panel.frames();
    panel.type('x'.repeat(120));
    await panel.frames();
    expect(panel.texts()).toContain('120 / 90');
    panel.press('Share');
    expect(mocks.emitSetAnnouncement).toHaveBeenCalledWith(
      'x'.repeat(90),
      'Alice',
      expect.stringMatching(/-Alice$/),
    );
  });

  it('should clear the announcement for everyone', async () => {
    panel = render(() => ReactEcs.createElement(TextAnnouncementsControl, { player: undefined }));
    await panel.frames();
    panel.press('Clear all');
    expect(mocks.emitClearAnnouncement).toHaveBeenCalledOnce();
  });
});
