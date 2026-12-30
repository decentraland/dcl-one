import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Engine, components, type Entity, type IEngine } from '@dcl/ecs';
import ReactEcs, { createReactBasedUiSystem } from '@dcl/react-ecs';
import { state } from '../packs/smart_items/assets/admin_toolkit/panel';
import { COLORS } from '../packs/smart_items/assets/admin_toolkit/theme';
import { clearAdminConfig, setAdminConfig } from '../packs/smart_items/assets/admin_toolkit/config';
import { createComponents, getComponents } from '../src/definitions';
import { ModerationControl } from '../packs/smart_items/assets/admin_toolkit/ModerationControl';
import { ModalUserList } from '../packs/smart_items/assets/admin_toolkit/UserListDialog';
import { TextAnnouncementsControl } from '../packs/smart_items/assets/admin_toolkit/Announcements';
import {
  SmartItemsControl,
  actionPickerState,
  resolveSelectedAction,
} from '../packs/smart_items/assets/admin_toolkit/SmartItemsControl';
import {
  TRY_AGAIN,
  parseTarget,
  type SceneAdmin,
} from '../packs/smart_items/assets/admin_toolkit/moderation';

// The Admin Tools' moderation, smart items and announcements tabs. The calls to the comms gatekeeper
// and the exchange with the scene's server are stubs.

const mocks = vi.hoisted(() => ({
  postSceneAdmin: vi.fn(),
  postSceneBan: vi.fn(),
  deleteSceneAdmin: vi.fn(),
  deleteSceneBan: vi.fn(),
  getSceneAdmins: vi.fn(),
  getSceneBans: vi.fn(),
  reportAdminsEdited: vi.fn(),
  announce: vi.fn(),
  currentAnnouncement: vi.fn(),
  clearAnnouncement: vi.fn(),
  playAction: vi.fn(),
  setVisible: vi.fn(),
}));

vi.mock('@dcl/sdk/ecs', () => vi.importActual('@dcl/ecs'));
vi.mock('@dcl/sdk/react-ecs', () => vi.importActual('@dcl/react-ecs'));
vi.mock('@dcl/asset-packs/dist/events', () => import('../src/events'));
vi.mock('../packs/smart_items/assets/admin_toolkit/gatekeeper', () => ({
  isPreview: () => false,
  getContentUrl: () => 'https://content.example',
  getSceneAdmins: mocks.getSceneAdmins,
  getSceneBans: mocks.getSceneBans,
  postSceneAdmin: mocks.postSceneAdmin,
  postSceneBan: mocks.postSceneBan,
  deleteSceneAdmin: mocks.deleteSceneAdmin,
  deleteSceneBan: mocks.deleteSceneBan,
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/client', () => ({
  reportAdminsEdited: mocks.reportAdminsEdited,
  announce: mocks.announce,
  currentAnnouncement: mocks.currentAnnouncement,
  clearAnnouncement: mocks.clearAnnouncement,
  playAction: mocks.playAction,
  setVisible: mocks.setVisible,
}));

const ADMIN = `0x${'a'.repeat(40)}`;
const NEWCOMER = `0x${'b'.repeat(40)}`;
const ADMINS: SceneAdmin[] = [{ name: 'Alice', address: ADMIN, canBeRemoved: true }];

const plain = (text: string) => text.replace(/<\/?b>/g, '');
// The gatekeeper's error, as the item's signed fetch returns it: the response's body.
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
    /** The first text field's entity. */
    field: () => Array.from(engine.getEntitiesWith(UiInput))[0][0],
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
  mocks.getSceneAdmins.mockResolvedValue([null, []]);
  mocks.getSceneBans.mockResolvedValue([null, { results: [] }]);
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

  it('should confirm a new admin in green, and have everyone read the admin list again', async () => {
    await addAdmin(NEWCOMER);
    expect(mocks.postSceneAdmin).toHaveBeenCalledWith({ admin: NEWCOMER });
    expect(mocks.getSceneAdmins).toHaveBeenCalledOnce();
    expect(mocks.reportAdminsEdited).toHaveBeenCalledOnce();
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
    expect(mocks.reportAdminsEdited).not.toHaveBeenCalled();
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

describe('the admin and ban lists', () => {
  const banned = (count: number) =>
    Array.from({ length: count }, (_, i) => ({ bannedAddress: `0x${i}`, name: `User ${i}` }));

  it('should show the last page that is left when the list gets shorter', async () => {
    let users = banned(11);
    panel = render(engine => ReactEcs.createElement(ModalUserList, { users, engine, type: 'ban' }));
    await panel.frames();
    panel.press('Next');
    await panel.frames();
    panel.press('Next');
    await panel.frames();
    expect(panel.texts()).toEqual(expect.arrayContaining(['3 / 3', 'User 10']));
    users = banned(10);
    await panel.frames();
    expect(panel.texts()).toEqual(expect.arrayContaining(['2 / 2', 'User 5']));
    panel.press('Prev');
    await panel.frames();
    expect(panel.texts()).toEqual(expect.arrayContaining(['1 / 2', 'User 0']));
    panel.press('Next');
    await panel.frames();
    users = banned(5);
    await panel.frames();
    expect(panel.texts()).toContain('User 0');
  });

  it('should close the question once the admin is removed, before the list is read', async () => {
    mocks.deleteSceneAdmin.mockResolvedValue([null, {}]);
    mocks.getSceneAdmins.mockReturnValue(new Promise(() => {}));
    panel = render(engine =>
      ReactEcs.createElement(ModalUserList, { users: ADMINS, engine, type: 'admin' }),
    );
    await panel.frames();
    panel.press('Remove');
    await panel.frames();
    expect(state.moderationControl.adminToRemove).toBe(ADMINS[0]);
    panel.press('Remove');
    await panel.frames();
    expect(mocks.deleteSceneAdmin).toHaveBeenCalledWith(ADMIN);
    expect(mocks.reportAdminsEdited).toHaveBeenCalledOnce();
    expect(state.moderationControl.adminToRemove).toBeUndefined();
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

describe('when an admin uses a smart item', () => {
  let engine: IEngine;
  let item: Entity;
  const OWNER = 512 as Entity;

  beforeEach(async () => {
    panel = render(on => {
      engine ??= on;
      return item === undefined
        ? ReactEcs.createElement('entity' as never)
        : ReactEcs.createElement(SmartItemsControl, { engine });
    });
    await panel.frames(1);
    createComponents(engine);
    components.VisibilityComponent(engine);
    const door = engine.addEntity();
    getComponents(engine).Actions.create(door, {
      id: 1,
      value: [
        { name: 'Open', type: 'start_tween', jsonPayload: '{}' },
        { name: 'Close', type: 'start_tween', jsonPayload: '{}' },
      ],
    } as never);
    setAdminConfig(
      {
        smartItemsControl: {
          isEnabled: true,
          smartItems: [{ entity: door, customName: 'Door', defaultAction: 'Close' }],
        },
      } as never,
      OWNER,
    );
    state.smartItemsControl.selectedSmartItem = 0;
    item = door;
    await panel.frames();
  });

  afterEach(() => {
    clearAdminConfig(OWNER);
    engine = undefined as never;
    item = undefined as never;
  });

  it('should ask the server to play the picked action', () => {
    panel!.press('Play action');
    expect(mocks.playAction).toHaveBeenCalledWith(item, 'Close');
  });

  it('should ask the server to hide it, and to show it once it is hidden', async () => {
    panel!.press('Hide entity');
    expect(mocks.setVisible).toHaveBeenLastCalledWith(item, false);
    components.VisibilityComponent(engine).create(item, { visible: false });
    await panel!.frames();
    panel!.press('Show entity');
    expect(mocks.setVisible).toHaveBeenLastCalledWith(item, true);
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
    expect(mocks.announce).toHaveBeenCalledWith('x'.repeat(90), 'Alice');
  });

  it('should keep the draft when the server is not there to take it', async () => {
    mocks.announce.mockReturnValue(false);
    panel = render(() => ReactEcs.createElement(TextAnnouncementsControl, { player: undefined }));
    await panel.frames();
    panel.type('Doors open at nine');
    await panel.frames();
    panel.press('Share');
    expect(state.textAnnouncementControl.text).toBe('Doors open at nine');
  });

  describe('when an admin shares a draft', () => {
    const DRAFT = 'Doors open at nine';
    const announced = (id: string, text: string) =>
      mocks.currentAnnouncement.mockReturnValue({ id, text, author: '' });

    beforeEach(async () => {
      mocks.announce.mockReturnValue(true);
      announced('old', DRAFT);
      panel = render(() => ReactEcs.createElement(TextAnnouncementsControl, { player: undefined }));
      await panel.frames();
      panel.type(DRAFT);
      await panel.frames();
      panel.press('Share');
      await panel.frames();
    });

    it('should keep it until the server announces it, as it may refuse', async () => {
      expect(state.textAnnouncementControl.text).toBe(DRAFT);
      announced('other', "Another admin's");
      await panel!.frames();
      expect(state.textAnnouncementControl.text).toBe(DRAFT);
      const field = panel!.field();
      announced('new', DRAFT);
      await panel!.frames();
      expect(state.textAnnouncementControl.text).toBe('');
      // The text field is a new one, so what the admin typed is gone from it too.
      expect(panel!.field()).not.toBe(field);
    });

    it('should keep what the admin typed after sharing', async () => {
      panel!.type('Doors open at ten');
      announced('new', DRAFT);
      await panel!.frames();
      expect(state.textAnnouncementControl.text).toBe('Doors open at ten');
    });
  });

  it('should clear the announcement for everyone', async () => {
    panel = render(() => ReactEcs.createElement(TextAnnouncementsControl, { player: undefined }));
    await panel.frames();
    panel.press('Clear all');
    expect(mocks.clearAnnouncement).toHaveBeenCalledOnce();
  });
});
