import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  components,
  createInputSystem,
  createPointerEventsSystem,
  Engine,
  type Entity,
} from '@dcl/ecs';
import { createReactBasedUiSystem } from '@dcl/react-ecs';
import { createComponents, getComponents, type LinkButton } from '../definitions';
import { getExplorerComponents } from '../components';
import { initAdminMessageBus } from './admin-message-bus';
import { isValidLinkUrl, MAX_LINK_URL_LENGTH, MAX_LINKS, parseLinkButton } from './link-buttons';
import { LinkButtons } from './LinkButtons';
import { LinkButtonsControl } from './LinkButtonsControl';
import { cancelEditLink, setAdminToolkitUiEntity, startEditLink } from './actions';
import { state } from './store';

type OnChange = { __onChangeCallbacks(entity: Entity, value: { value: string }): void };
type Handler = (payload: unknown, sender: string) => void;
const room = vi.hoisted(() => ({
  // The client whose code runs: what it registers and sends is its own.
  acting: undefined as undefined | { wallet: string; handlers: Map<string, Handler> },
  queue: [] as { from: string; message: string; payload: unknown }[],
  mobile: false,
}));
vi.mock('@dcl/sdk/message-bus', () => ({
  MessageBus: class {
    private readonly handlers = room.acting!.handlers;
    on(type: string, handler: Handler) {
      this.handlers.set(type, handler);
    }
  },
}));
vi.mock('~system/CommunicationsController', () => ({
  send: async (request: { message: string }) => {
    room.queue.push({ from: room.acting!.wallet, ...JSON.parse(request.message) });
    return {};
  },
}));
vi.mock('@dcl/sdk/platform', () => ({ isMobile: () => room.mobile }));
vi.mock('./fetch-utils', () => ({ isPreview: () => false, getDomain: () => 'org' }));
vi.mock('./VideoControl/index', () => ({ DEFAULT_VOLUME: 1 }));

const ADMINS = ['0xAna', '0xBo'];
let clients: ReturnType<typeof join>[] = [];

/** A player whose client starts the scene. */
function join(wallet: string) {
  const engine = Engine();
  createComponents(engine);
  getExplorerComponents(engine);
  const components = getComponents(engine);
  const entity = engine.addEntity();
  components.AdminTools.create(entity, components.AdminTools.schema.create());
  components.TextAnnouncements.create(entity, { text: '', author: '', id: '' });
  components.LinkButtons.create(entity, { links: [] });
  const seat = { wallet, handlers: new Map<string, Handler>() };
  const run = <T>(fn: () => T): T => {
    const before = room.acting;
    room.acting = seat;
    try {
      return fn();
    } finally {
      room.acting = before;
    }
  };
  const bus = run(() =>
    initAdminMessageBus(engine, ADMINS.map(address => ({ address })) as never, entity, {
      getPlayer: () => ({ userId: wallet }),
      onEnterScene: () => {},
    } as never),
  );
  const client = {
    ...seat,
    engine,
    entity,
    run,
    bus,
    links: () => components.LinkButtons.get(entity).links.map(link => link.name),
    reported: () => bus.reportedLinkButtons().map(link => link.name),
    add: (id: string, name = id, hidden = false) =>
      run(() => bus.emitSetLinkButton({ id, name, url: `https://example.com/${name}`, hidden })),
    remove: (id: string) => run(() => bus.emitRemoveLinkButton(id)),
    keep: () => run(() => bus.emitKeepLinkButtons(bus.reportedLinkButtons())),
  };
  clients.push(client);
  return client;
}

const leave = (client: ReturnType<typeof join>) => {
  clients = clients.filter(other => other !== client);
};

/** Delivers what was sent, and the replies to it. `lost` drops the messages it answers true for. */
function deliver(lost: (message: string) => boolean = () => false) {
  while (room.queue.length) {
    const { from, message, payload } = room.queue.shift()!;
    if (lost(message)) continue;
    for (const client of clients) {
      if (client.wallet === from) continue;
      client.run(() => client.handlers.get(message)?.(structuredClone(payload), from));
    }
  }
}

beforeEach(() => {
  clients = [];
  room.queue = [];
  room.mobile = false;
});

describe('when an admin posts links', () => {
  it('should show them to every player, in the same order', () => {
    const [ana, bo, player] = [join('0xAna'), join('0xBo'), join('0xPlayer')];
    ana.add('2', 'Tickets');
    bo.add('1', 'Slido');
    deliver();
    for (const client of [ana, bo, player]) expect(client.links()).toEqual(['Slido', 'Tickets']);
  });

  it('should ignore a link from a player who is not an admin', () => {
    const [player, other] = [join('0xPlayer'), join('0xOther')];
    player.add('1', 'Fake');
    deliver();
    expect(other.links()).toEqual([]);
  });

  it('should refuse a blank name or URL, from the panel and from the room', () => {
    const [ana, player] = [join('0xAna'), join('0xPlayer')];
    const blank = (link: Partial<LinkButton>) =>
      ana.run(() =>
        ana.bus.emitSetLinkButton({
          id: '1',
          name: 'a',
          url: 'https://a.co',
          hidden: false,
          ...link,
        }),
      );
    expect(blank({ name: '' })).toBe(false);
    expect(blank({ name: '   ' })).toBe(false);
    expect(blank({ url: '' })).toBe(false);
    expect(blank({ url: 'https://' })).toBe(false);
    const receive = player.handlers.get('admin:set-link-button')!;
    receive({ id: '1', name: ' ', url: 'https://a.co', at: 1 }, '0xAna');
    receive({ id: '1', name: 'a', url: '', at: 1 }, '0xAna');
    deliver();
    expect(ana.links()).toEqual([]);
    expect(player.links()).toEqual([]);
  });

  it(`should take ${MAX_LINKS} links and no more, and still take changes to them`, () => {
    const ana = join('0xAna');
    for (let i = 0; i < MAX_LINKS; i++) expect(ana.add(`${i}`)).toBe(true);
    expect(ana.add('extra')).toBe(false);
    expect(ana.links()).toHaveLength(MAX_LINKS);
    expect(ana.add('3', 'changed')).toBe(true);
    ana.remove('0');
    expect(ana.add('extra')).toBe(true);
  });
});

describe('when an admin reloads', () => {
  it('should list the links from another admin who is in the scene', () => {
    const [ana, bo] = [join('0xAna'), join('0xBo')];
    ana.add('1', 'Slido');
    deliver();
    leave(ana);
    const back = join('0xAna');
    deliver();
    expect(back.links()).toEqual(['Slido']);
    expect(back.reported()).toEqual([]);
    expect(bo.links()).toEqual(['Slido']);
  });

  it('should list the links that only players still hold, and manage them once kept', () => {
    const [ana, player] = [join('0xAna'), join('0xPlayer')];
    ana.add('1', 'Slido');
    ana.add('2', 'Tickets', true);
    deliver();
    leave(ana);
    const back = join('0xAna');
    deliver();
    expect(back.reported()).toEqual(['Slido', 'Tickets']);

    back.keep();
    deliver();
    expect(back.reported()).toEqual([]);
    expect(back.links()).toEqual(['Slido', 'Tickets']);
    back.remove('1');
    deliver();
    expect(player.links()).toEqual(['Tickets']);
  });

  it('should remove a link for the players without keeping it first', () => {
    const [ana, player] = [join('0xAna'), join('0xPlayer')];
    ana.add('1', 'Slido');
    deliver();
    leave(ana);
    const back = join('0xAna');
    deliver();
    back.remove('1');
    deliver();
    expect(player.links()).toEqual([]);
    expect(back.reported()).toEqual([]);
  });

  it('should not clear the links it does not know when it posts another', () => {
    const [ana, player] = [join('0xAna'), join('0xPlayer')];
    ana.add('1', 'Slido');
    deliver();
    leave(ana);
    const back = join('0xAna');
    back.add('2', 'Tickets');
    deliver();
    join('0xLate');
    deliver();
    expect(player.links()).toEqual(['Slido', 'Tickets']);
  });

  it("should never pass on a player's made-up link, and list the version most players hold", () => {
    const [ana, player, other] = [join('0xAna'), join('0xPlayer'), join('0xOther')];
    ana.add('1', 'Slido');
    deliver();
    leave(ana);
    const back = join('0xAna');
    const fake = { id: '1', name: 'Slido', url: 'https://evil.example', hidden: false, at: 9e15 };
    back.run(() =>
      back.handlers.get('admin:sync-state')!({ video: [], linkButtons: [fake] }, '0xEvil'),
    );
    deliver();
    expect(back.bus.reportedLinkButtons()).toEqual([
      { id: '1', name: 'Slido', url: 'https://example.com/Slido', hidden: false },
    ]);
    const late = join('0xLate');
    deliver();
    for (const client of [back, late]) expect(client.links()).toEqual([]);
    for (const client of [player, other, late]) expect(client.reported()).toEqual([]);
  });

  it('should count the reported links towards the limit', () => {
    const ana = join('0xAna');
    join('0xPlayer');
    for (let i = 0; i < MAX_LINKS; i++) ana.add(`${i}`);
    deliver();
    leave(ana);
    const back = join('0xAna');
    deliver();
    expect(back.add('extra')).toBe(false);
  });
});

describe('when a player misses the removal of the last link', () => {
  it('should drop it at the next reply of an admin', () => {
    const [ana, player] = [join('0xAna'), join('0xPlayer')];
    ana.add('1', 'Slido');
    deliver();
    ana.remove('1');
    deliver(message => message === 'admin:remove-link-button');
    expect(player.links()).toEqual(['Slido']);
    join('0xLate');
    deliver();
    expect(player.links()).toEqual([]);
    expect(ana.reported()).toEqual([]);
  });
});

describe('when a link is checked', () => {
  it.each(['https://slido.com', 'http://slido.com/event?id=1#a', ' https://sub.example.co.uk/a '])(
    'should accept %s',
    url => expect(isValidLinkUrl(url)).toBe(true),
  );

  it.each([
    '',
    'slido.com',
    'https://',
    'https://slido',
    'https://slido.com/a b',
    'https://slido.com@evil.example',
    'javascript:alert(1)',
    `https://a.co/${'a'.repeat(MAX_LINK_URL_LENGTH)}`,
  ])('should refuse %s', url => expect(isValidLinkUrl(url)).toBe(false));

  it('should trim the name and cut it to its limit', () => {
    const link = { id: '1', name: `  ${'a'.repeat(30)}`, url: ' https://a.co ', hidden: false };
    expect(parseLinkButton(link)).toEqual({ ...link, name: 'a'.repeat(24), url: 'https://a.co' });
  });
});

describe('when the links are drawn', () => {
  function draw(isAdmin: boolean) {
    const client = join('0xAna');
    setAdminToolkitUiEntity(client.entity);
    state.panelOpen = true;
    cancelEditLink();
    const { engine } = client;
    const pointer = createPointerEventsSystem(engine, createInputSystem(engine));
    const ui = createReactBasedUiSystem(engine, pointer as never);
    ui.setUiRenderer(() => [
      LinkButtonsControl({ engine, state }),
      LinkButtons({ engine, state, isAdmin }),
    ]);
    const Text = components.UiText(engine);
    const Transform = components.UiTransform(engine);
    const Input = components.UiInput(engine);
    const Result = components.UiInputResult(engine);
    const texts = () =>
      [...engine.getEntitiesWith(Text)].map(([entity, { value }]) => ({ entity, value }));
    return {
      ...client,
      tick: () => client.run(() => engine.update(0.1)),
      texts: () => texts().map(text => text.value),
      fields: () => [...engine.getEntitiesWith(Input)].map(([, input]) => input.value ?? ''),
      // What the explorer does when the player types in the field at `index`.
      type: (index: number, value: string) => {
        const [entity] = [...engine.getEntitiesWith(Input)][index];
        Result.createOrReplace(entity, { value, isSubmit: false });
        (Result as unknown as OnChange).__onChangeCallbacks(entity, { value });
      },
      // The box of the row that holds the player's button for `name`.
      row: (name: string) => {
        const label = texts()
          .filter(text => text.value === `<b>${name}</b>`)
          .pop();
        const button = label && Transform.get(label.entity).parent;
        return button === undefined
          ? undefined
          : Transform.get(Transform.get(button as Entity).parent as Entity);
      },
    };
  }

  it('should fill the fields with the link to edit, right after the same link was added', async () => {
    const p = draw(true);
    await p.tick();
    p.type(0, 'Slido');
    p.type(1, 'https://slido.com');
    await p.tick();
    expect(state.linkButtonsControl).toMatchObject({
      draftName: 'Slido',
      draftUrl: 'https://slido.com',
    });
    p.add('1', 'Slido');
    cancelEditLink();
    await p.tick();
    expect(p.fields()).toEqual(['', '']);
    startEditLink('1', 'Slido', 'https://slido.com');
    await p.tick();
    expect(p.fields()).toEqual(['Slido', 'https://slido.com']);
    expect(p.texts()).toContain('<b>Save</b>');
  });

  it('should offer to add a new link when the one being edited was removed', async () => {
    const p = draw(true);
    p.add('1', 'Slido');
    startEditLink('1', 'Slido', 'https://slido.com');
    await p.tick();
    p.remove('1');
    await p.tick();
    expect(p.texts()).toContain('<b>Add</b>');
    expect(p.texts()).not.toContain('<b>Save</b>');
  });

  it.each([
    { mobile: false, isAdmin: true, top: 16 },
    { mobile: true, isAdmin: false, top: 16 },
    { mobile: true, isAdmin: true, top: 78 },
  ])('should keep the row in the middle half (%o)', async ({ mobile, isAdmin, top }) => {
    room.mobile = mobile;
    const p = draw(isAdmin);
    state.panelOpen = false;
    p.add('1', 'Slido');
    await p.tick();
    expect(p.row('Slido')).toMatchObject({ positionLeft: 25, width: 50, positionTop: top });
  });

  it('should hide the row behind the open admin panel on a phone', async () => {
    room.mobile = true;
    const p = draw(true);
    p.add('1', 'Slido');
    await p.tick();
    const open = p.texts().filter(text => text === '<b>Slido</b>').length;
    state.panelOpen = false;
    await p.tick();
    expect(p.texts().filter(text => text === '<b>Slido</b>').length).toBe(open + 1);
  });
});
