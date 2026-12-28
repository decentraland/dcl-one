import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  components,
  createInputSystem,
  createPointerEventsSystem,
  Engine,
  type Entity,
} from '@dcl/ecs';
import { createReactBasedUiSystem } from '@dcl/react-ecs';
import {
  hostLines,
  isValidLinkUrl,
  type LinkButton,
  MAX_LINK_URL_LENGTH,
  MAX_LINKS,
  MAX_REPORTERS,
  parseLinkButton,
  startLinkSync,
} from '../packs/smart_items/assets/admin_toolkit/links';
import {
  cancelEditLink,
  linkForm,
  LinkButtons,
  LinkButtonsControl,
  startEditLink,
} from '../packs/smart_items/assets/admin_toolkit/LinkButtons';
import { state } from '../src/admin-toolkit-ui/store';

type OnChange = { __onChangeCallbacks(entity: Entity, value: { value: string }): void };
type Handler = (payload: unknown, sender: string) => void;
const room = vi.hoisted(() => ({
  // The client whose code runs: what it registers and sends is its own.
  acting: undefined as undefined | { wallet: string; handlers: Map<string, Handler> },
  queue: [] as { from: string; message: string; payload: unknown }[],
  // Every message sent, delivered or not.
  sent: [] as { from: string; message: string }[],
  mobile: false,
  // Wallets with an avatar in the scene besides the clients that joined.
  avatars: new Set<string>(),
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
    const message = { from: room.acting!.wallet, ...JSON.parse(request.message) };
    room.queue.push(message);
    room.sent.push({ from: message.from, message: message.message });
    return {};
  },
}));
vi.mock('@dcl/sdk/platform', () => ({ isMobile: () => room.mobile }));
vi.mock('@dcl/sdk/react-ecs', () => vi.importActual('@dcl/react-ecs'));
// The smart item reads only the admin panel's theme and state from the package.
vi.mock('@dcl/asset-packs/dist/admin-toolkit-ui/panel-api', async () => ({
  ...(await import('../src/admin-toolkit-ui/theme')),
  state: (await import('../src/admin-toolkit-ui/store')).state,
  getContentUrl: () => 'https://content.example',
}));

const ADMINS = ['0xana', '0xbo'];
let clients: ReturnType<typeof join>[] = [];

/** A player whose client starts the scene. */
function join(wallet: string) {
  const engine = Engine();
  const entity = engine.addEntity();
  const seat = { wallet, handlers: new Map<string, Handler>() };
  const onLeave: ((userId: string) => void)[] = [];
  const run = <T>(fn: () => T): T => {
    const before = room.acting;
    room.acting = seat;
    try {
      return fn();
    } finally {
      room.acting = before;
    }
  };
  const sync = run(() =>
    startLinkSync(
      engine,
      {
        // Like the SDK's: a user id is found only if its avatar is in the scene, by exact address.
        getPlayer: user =>
          !user
            ? { userId: wallet }
            : clients.some(client => client.wallet === user.userId) || room.avatars.has(user.userId)
              ? { userId: user.userId }
              : null,
        onEnterScene: () => {},
        onLeaveScene: cb => onLeave.push(cb),
      },
      address => ADMINS.includes(address.toLowerCase()),
      () => true,
    ),
  );
  const client = {
    ...seat,
    engine,
    entity,
    run,
    sync,
    onLeave,
    // A frame's systems run after an await, so the client is the one acting until it ends.
    wait: async (seconds: number) => {
      for (let i = 0; i < seconds; i++) {
        const before = room.acting;
        room.acting = seat;
        try {
          await engine.update(1);
        } finally {
          room.acting = before;
        }
      }
    },
    links: () => sync.links().map(link => link.name),
    reported: () => sync.reported().map(link => link.name),
    add: (id: string, name = id, hidden = false) =>
      run(() => sync.post({ id, name, url: `https://example.com/${name}`, hidden })),
    remove: (id: string) => run(() => sync.remove(id)),
    // Keeps the reported version of a link that has this name, as the panel's Keep does.
    keep: (name: string) =>
      run(() => {
        const { players: _players, ...link } = sync.reported().find(each => each.name === name)!;
        return sync.post(link);
      }),
  };
  clients.push(client);
  return client;
}

const leave = (client: ReturnType<typeof join>) => {
  clients = clients.filter(other => other !== client);
  client.sync.stop();
  for (const other of clients) other.run(() => other.onLeave.forEach(cb => cb(client.wallet)));
};

/** Runs every client's frames for `seconds`, one second at a time, delivering after each frame. */
async function waitAll(seconds: number) {
  for (let i = 0; i < seconds; i++) {
    for (const client of clients) {
      await client.wait(1);
      deliver();
    }
  }
}

const sentBy = (wallet: string, message: string) =>
  room.sent.filter(sent => sent.from === wallet && sent.message === message).length;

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
  room.sent = [];
  room.mobile = false;
  // A visitor with an avatar, who sends made-up reports.
  room.avatars = new Set(['0xEvil']);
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
        ana.sync.post({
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
    const receive = player.handlers.get('admin:link-set')!;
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

  it(`should show the same ${MAX_LINKS} newest links everywhere when two admins add at once`, async () => {
    const [ana, bo, player] = [join('0xAna'), join('0xBo'), join('0xPlayer')];
    for (let i = 0; i < 6; i++) {
      expect(ana.add(`1-${i}`, `Ana${i}`)).toBe(true);
      expect(bo.add(`2-${i}`, `Bo${i}`)).toBe(true);
    }
    deliver();
    const newest = [2, 3, 4, 5].map(i => `Ana${i}`).concat([0, 1, 2, 3, 4, 5].map(i => `Bo${i}`));
    for (const client of [ana, bo, player]) expect(client.links()).toEqual(newest);
    const late = join('0xLate');
    deliver();
    await waitAll(1);
    expect(late.links()).toEqual(newest);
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

  it('should list the links that only players still hold, and manage each one once kept', () => {
    const [ana, player] = [join('0xAna'), join('0xPlayer')];
    ana.add('1', 'Slido');
    ana.add('2', 'Tickets', true);
    deliver();
    leave(ana);
    const back = join('0xAna');
    deliver();
    expect(back.reported()).toEqual(['Slido', 'Tickets']);

    expect(back.keep('Slido')).toBe(true);
    deliver();
    expect(back.reported()).toEqual(['Tickets']);
    expect(back.links()).toEqual(['Slido']);
    back.keep('Tickets');
    deliver();
    expect(back.reported()).toEqual([]);
    expect(back.links()).toEqual(['Slido', 'Tickets']);
    expect(back.sync.links()[1].hidden).toBe(true);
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

  it("should never pass on a player's made-up link, and list every version apart", () => {
    const [ana, player, other] = [join('0xAna'), join('0xPlayer'), join('0xOther')];
    ana.add('1', 'Slido');
    deliver();
    leave(ana);
    const back = join('0xAna');
    const fake = { id: '1', name: 'Slido', url: 'https://evil.example', hidden: false, at: 9e15 };
    back.run(() => back.handlers.get('admin:links-sync')!({ links: [fake] }, '0xEvil'));
    deliver();
    expect(back.sync.reported()).toEqual([
      {
        id: '1',
        name: 'Slido',
        url: 'https://example.com/Slido',
        hidden: false,
        players: 2,
        versions: 2,
      },
      {
        id: '1',
        name: 'Slido',
        url: 'https://evil.example',
        hidden: false,
        players: 1,
        versions: 2,
      },
    ]);
    const late = join('0xLate');
    deliver();
    for (const client of [back, late]) expect(client.links()).toEqual([]);
    for (const client of [player, other, late]) expect(client.reported()).toEqual([]);

    // Keeping one version posts only that one, and the other is no longer listed.
    back.run(() =>
      back.sync.post({ id: '1', name: 'Slido', url: 'https://example.com/Slido', hidden: false }),
    );
    deliver();
    expect(back.sync.reported()).toEqual([]);
    for (const client of [player, other, late]) {
      expect(client.sync.links().map(link => link.url)).toEqual(['https://example.com/Slido']);
    }
  });

  it('should forget what a player reported once they leave', () => {
    const [ana, player] = [join('0xAna'), join('0xPlayer')];
    ana.add('1', 'Slido');
    deliver();
    leave(ana);
    const back = join('0xAna');
    deliver();
    expect(back.reported()).toEqual(['Slido']);
    leave(player);
    expect(back.reported()).toEqual([]);
  });

  it("should list a visitor's made-up links only for the admin, and never block Add", () => {
    const [ana, player] = [join('0xAna'), join('0xPlayer')];
    const fakes = Array.from({ length: MAX_LINKS }, (_, i) => ({
      id: `fake-${i}`,
      name: `Fake ${i}`,
      url: 'https://evil.example',
      hidden: false,
      at: 1,
    }));
    ana.run(() => ana.handlers.get('admin:links-sync')!({ links: fakes }, '0xEvil'));
    expect(ana.reported()).toHaveLength(MAX_LINKS);
    deliver();
    expect(player.links()).toEqual([]);
    expect(ana.add('1', 'Slido')).toBe(true);
    deliver();
    expect(player.links()).toEqual(['Slido']);
    for (const fake of fakes) ana.remove(fake.id);
    expect(ana.reported()).toEqual([]);
  });

  it(`should keep the ${MAX_LINKS} newest when it adds a link while players hold ${MAX_LINKS}`, () => {
    const [ana, player] = [join('0xAna'), join('0xPlayer')];
    for (let i = 0; i < MAX_LINKS; i++) ana.add(`${i}`);
    deliver();
    leave(ana);
    const back = join('0xAna');
    deliver();
    expect(back.reported()).toHaveLength(MAX_LINKS);
    expect(back.add('extra')).toBe(true);
    deliver();
    expect(player.links()).toHaveLength(MAX_LINKS);
    expect(player.links()).toContain('extra');
    expect(player.links()).not.toContain('0');
  });

  it("should still remember a real link's removal after removing many made-up links", () => {
    const [ana, player] = [join('0xAna'), join('0xPlayer')];
    ana.add('1', 'Slido');
    deliver();
    ana.remove('1');
    // The player misses the removal, so it still holds the link.
    deliver(message => message === 'admin:link-remove');
    expect(player.links()).toEqual(['Slido']);
    const fakes = Array.from({ length: 60 }, (_, i) => ({
      id: `fake-${i}`,
      name: `Fake ${i}`,
      url: 'https://evil.example',
      hidden: false,
      at: 1,
    }));
    ana.run(() => ana.handlers.get('admin:links-sync')!({ links: fakes }, '0xEvil'));
    for (const fake of fakes) ana.remove(fake.id);
    deliver();
    const stale = {
      id: '1',
      name: 'Slido',
      url: 'https://example.com/Slido',
      hidden: false,
      at: 1,
    };
    ana.run(() => ana.handlers.get('admin:links-sync')!({ links: [stale] }, '0xPlayer'));
    expect(ana.reported()).toEqual([]);
  });
});

describe('when a player joins a scene with links and no screen', () => {
  it('should stop asking for the state at the first answer of an admin', async () => {
    const ana = join('0xAna');
    const players = [join('0xP1'), join('0xP2'), join('0xP3')];
    ana.add('1', 'Slido');
    deliver();
    // Ana's own requests, which players answer, run out first: only the late player's count here.
    await waitAll(11);
    room.sent = [];
    const late = join('0xLate');
    deliver();
    await waitAll(15);
    expect(late.links()).toEqual(['Slido']);
    expect(sentBy('0xLate', 'admin:links-request')).toBe(1);
    for (const player of players) expect(sentBy(player.wallet, 'admin:links-sync')).toBe(0);
  });

  it('should answer an admin who is alone with the players once, not at every request', async () => {
    const ana = join('0xAna');
    const players = [join('0xP1'), join('0xP2')];
    ana.add('1', 'Slido');
    deliver();
    leave(ana);
    const back = join('0xAna');
    for (let i = 0; i < 15; i++) {
      deliver();
      await back.wait(1);
    }
    expect(sentBy('0xAna', 'admin:links-request')).toBeGreaterThan(1);
    for (const player of players) expect(sentBy(player.wallet, 'admin:links-sync')).toBe(1);
    expect(back.reported()).toEqual(['Slido']);
  });
});

describe('when a player misses the removal of the last link', () => {
  it('should drop it at the next reply of an admin', async () => {
    const [ana, player] = [join('0xAna'), join('0xPlayer')];
    ana.add('1', 'Slido');
    deliver();
    ana.remove('1');
    deliver(message => message === 'admin:link-remove');
    expect(player.links()).toEqual(['Slido']);
    join('0xLate');
    deliver();
    await waitAll(1);
    expect(player.links()).toEqual([]);
    expect(ana.reported()).toEqual([]);
  });
});

describe('when a host is split into lines', () => {
  it('should keep it whole, cutting at dots where it can', () => {
    expect(hostLines('decentraland.org', 30)).toEqual(['decentraland.org']);
    expect(hostLines('www.sli.do.event-login.attacker.example', 30)).toEqual([
      'www.sli.do.event-login.',
      'attacker.example',
    ]);
    expect(hostLines('a'.repeat(65), 30)).toEqual(['a'.repeat(30), 'a'.repeat(30), 'a'.repeat(5)]);
    for (const host of [
      'x.co',
      'a.b.c.d.e.f.g.h.i.j.k.l.m.n.o.p.q.r.s.t',
      `${'b'.repeat(40)}.co`,
    ]) {
      expect(hostLines(host, 10).join('')).toBe(host);
      expect(Math.max(...hostLines(host, 10).map(line => line.length))).toBeLessThanOrEqual(10);
    }
  });
});

describe('when a link is checked', () => {
  it.each([
    'https://slido.com',
    'http://slido.com/event?id=1#a',
    ' https://sub.example.co.uk/a ',
    'https://slido.com:8443/a',
    // A punycode name shows as it opens.
    'https://xn--sldo-m9d.com',
    'https://slido.com/%3Cb%3E?q=%3C#%3E',
  ])('should accept %s', url => expect(isValidLinkUrl(url)).toBe(true));

  it.each([
    '',
    'slido.com',
    'https://',
    'https://slido',
    'https://slido.com/a b',
    'https://slido.com@evil.example',
    'https://evil.example\\.slido.com',
    // Look-alike and hidden characters show one site and open another (its punycode form).
    'https://sl\u0456do.com',
    'https://sli\u200bdo.com',
    // Addresses with no domain name.
    'https://0x7f.1',
    'https://127.0.0.1/a',
    'http://localhost:3000',
    'https://-slido.com',
    'javascript:alert(1)',
    // The panel's labels apply formatting tags.
    'https://example.com/<size=200>HOLA',
    'https://example.com?a=<b>',
    'https://example.com#<b>',
    'https://example.com/<',
    'https://example.com/>',
    `https://a.co/${'a'.repeat(MAX_LINK_URL_LENGTH)}`,
  ])('should refuse %s', url => expect(isValidLinkUrl(url)).toBe(false));

  it('should drop formatting tags from the name', () => {
    const link = { id: '1', name: '<color=red><size=90>Big</size></color>', url: 'https://a.co' };
    expect(parseLinkButton({ ...link, hidden: false })?.name).toBe('Big');
    expect(parseLinkButton({ ...link, name: '<b></b>', hidden: false })).toBeNull();
  });

  it('should trim the name and cut it to its limit', () => {
    const link = { id: '1', name: `  ${'a'.repeat(30)}`, url: ' https://a.co ', hidden: false };
    expect(parseLinkButton(link)).toEqual({ ...link, name: 'a'.repeat(24), url: 'https://a.co' });
  });
});

describe('when players report links', () => {
  const sync = (client: ReturnType<typeof join>, sender: string, links: unknown[]) =>
    client.run(() => client.handlers.get('admin:links-sync')!({ links }, sender));
  const fake = (id: string) => ({ id, name: `Fake ${id}`, url: 'https://evil.example', at: 1 });

  it('should ignore a report from a wallet with no avatar in the scene', () => {
    const ana = join('0xAna');
    sync(ana, '0xGhost', [fake('1')]);
    expect(ana.reported()).toEqual([]);
    room.avatars.add('0xGhost');
    sync(ana, '0xGhost', [fake('1')]);
    expect(ana.reported()).toEqual(['Fake 1']);
  });

  it('should take a report from a player who walked in, whatever the letter case', () => {
    const enter: ((player: { userId: string }) => void)[] = [];
    const engine = Engine();
    const seat = { wallet: '0xAna', handlers: new Map<string, Handler>() };
    room.acting = seat;
    const sync = startLinkSync(
      engine,
      {
        getPlayer: user => (user ? null : { userId: '0xAna' }),
        onEnterScene: cb => enter.push(cb),
        onLeaveScene: () => {},
      },
      address => ADMINS.includes(address.toLowerCase()),
      () => true,
    );
    const report = () => seat.handlers.get('admin:links-sync')!({ links: [fake('1')] }, '0xabcdef');
    report();
    expect(sync.reported()).toEqual([]);
    for (const cb of enter) cb({ userId: '0xABCDEF' });
    report();
    room.acting = undefined;
    sync.stop();
    expect(sync.reported().map(link => link.name)).toEqual(['Fake 1']);
  });

  it(`should let new reports replace the oldest once ${MAX_REPORTERS} players reported`, () => {
    const ana = join('0xAna');
    for (let i = 0; i < MAX_REPORTERS; i++) {
      room.avatars.add(`0xGuest${i}`);
      sync(ana, `0xGuest${i}`, [fake(`f${i}`)]);
    }
    room.avatars.add('0xReal');
    sync(ana, '0xReal', [{ id: '1', name: 'Slido', url: 'https://slido.com', at: 1 }]);
    expect(ana.reported()).toContain('Slido');
    expect(ana.reported()).not.toContain('Fake f0');
  });
});

describe('when a visitor asks for the links over and over', () => {
  it('should answer at most once a second, the requests in between with one answer', async () => {
    const ana = join('0xAna');
    const visitor = join('0xVisitor');
    ana.add('1', 'Slido');
    deliver();
    await waitAll(11);
    room.sent = [];
    const ask = () => ana.run(() => ana.handlers.get('admin:links-request')!({}, visitor.wallet));
    for (let i = 0; i < 20; i++) ask();
    expect(sentBy('0xAna', 'admin:links-sync')).toBe(1);
    await ana.wait(1);
    expect(sentBy('0xAna', 'admin:links-sync')).toBe(2);
    await ana.wait(3);
    expect(sentBy('0xAna', 'admin:links-sync')).toBe(2);
  });
});

describe('when two admins change the same link at the same moment', () => {
  const at = 5e12;
  const ana = { id: '1', name: 'Slido', url: 'https://slido.com/ana', hidden: false, at };
  const bo = { ...ana, url: 'https://slido.com/bo' };

  it('should keep the same change on every client, whatever order they arrive in', () => {
    const [p1, p2] = [join('0xP1'), join('0xP2')];
    const set = (client: ReturnType<typeof join>, link: unknown, sender: string) =>
      client.run(() => client.handlers.get('admin:link-set')!(link, sender));
    set(p1, ana, '0xAna');
    set(p1, bo, '0xBo');
    set(p2, bo, '0xBo');
    set(p2, ana, '0xAna');
    expect(p1.sync.links()).toEqual(p2.sync.links());
  });

  it('should let a removal win over a change made at the same moment', () => {
    const [p1, p2] = [join('0xP1'), join('0xP2')];
    const set = (client: ReturnType<typeof join>) =>
      client.run(() => client.handlers.get('admin:link-set')!(ana, '0xAna'));
    const remove = (client: ReturnType<typeof join>) =>
      client.run(() => client.handlers.get('admin:link-remove')!({ id: '1', at }, '0xBo'));
    set(p1);
    remove(p1);
    remove(p2);
    set(p2);
    expect(p1.links()).toEqual([]);
    expect(p2.links()).toEqual([]);
  });
});

describe('when nothing changes between frames', () => {
  it('should hand the panel and the buttons the lists it already worked out', async () => {
    const ana = join('0xAna');
    ana.add('1', 'Slido');
    ana.add('2', 'Tickets', true);
    const [links, visible, reported] = [ana.sync.links(), ana.sync.visible(), ana.sync.reported()];
    expect(visible.map(link => link.name)).toEqual(['Slido']);
    await ana.wait(3);
    expect(ana.sync.links()).toBe(links);
    expect(ana.sync.visible()).toBe(visible);
    expect(ana.sync.reported()).toBe(reported);
  });
});

describe('when the links are drawn', () => {
  function draw(isAdmin: boolean) {
    const client = join('0xAna');
    state.panelOpen = true;
    cancelEditLink();
    const { engine } = client;
    const pointer = createPointerEventsSystem(engine, createInputSystem(engine));
    const ui = createReactBasedUiSystem(engine, pointer as never);
    ui.setUiRenderer(() => [
      LinkButtonsControl({ sync: client.sync }),
      LinkButtons({ sync: client.sync, isAdmin }),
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
    expect(linkForm()).toMatchObject({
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

  it('should show each reported version with the whole host it opens', async () => {
    const p = draw(true);
    const host = 'www.sli.do.event-login.attacker.example';
    const report = (sender: string, url: string) =>
      p.run(() =>
        p.handlers.get('admin:links-sync')!(
          { links: [{ id: '1', name: 'Slido', url, hidden: false, at: 1 }] },
          sender,
        ),
      );
    room.avatars.add('0xPlayer').add('0xOther');
    report('0xPlayer', 'https://slido.com/event/123');
    report('0xOther', 'https://slido.com/event/123');
    report('0xEvil', `https://${host}/login`);
    await p.tick();
    const texts = p.texts();
    expect(texts).toEqual(
      expect.arrayContaining([
        'slido.com',
        '/event/123',
        'www.sli.do.event-login.',
        'attacker.example',
        '/login',
        'Reported by 2 players',
        '2 different versions',
        'Reported by 1 player',
      ]),
    );
    expect(texts.filter(text => text === '<b>Keep</b>')).toHaveLength(2);
  });

  it('should never draw a formatting tag from a URL, whoever sends the link', async () => {
    const p = draw(true);
    await p.tick();
    const url = 'https://example.com/<size=200>HOLA';
    const link = { id: '1', name: 'Slido', url, hidden: false, at: 1 };
    room.avatars.add('0xPlayer');
    const receive = (type: string, payload: unknown, sender: string) =>
      p.run(() => p.handlers.get(type)!(payload, sender));
    receive(
      'admin:links-sync',
      { links: [link, { ...link, id: '2', url: 'https://a.co/ok' }] },
      '0xPlayer',
    );
    receive('admin:link-set', { ...link, id: '3' }, '0xBo');
    receive('admin:links-sync', { links: [{ ...link, id: '4' }] }, '0xBo');
    expect(p.run(() => p.sync.post({ id: '5', name: 'Slido', url, hidden: false }))).toBe(false);
    p.type(0, 'Slido');
    p.type(1, url);
    await p.tick();
    // The visitor's other link is still listed.
    expect(p.texts()).toEqual(
      expect.arrayContaining(['a.co', '/ok', 'Enter a full link, like https://example.com']),
    );
    expect(p.texts().filter(text => text.includes('size=200'))).toEqual([]);
    expect(p.links()).toEqual([]);
  });

  it('should draw each field as one input as tall as its box', async () => {
    const p = draw(true);
    await p.tick();
    const Transform = components.UiTransform(p.engine);
    const inputs = [...p.engine.getEntitiesWith(components.UiInput(p.engine))];
    expect(inputs).toHaveLength(2);
    for (const [entity, input] of inputs) {
      expect(Transform.get(entity).height).toBe(40);
      // The same inset as the library's text field, so the text does not touch the border.
      expect(Transform.get(entity).paddingLeft).toBe(14);
      expect(input.textAlign).toBe(3); // TAM_MIDDLE_LEFT
    }
  });

  it('should give every line of a row its own height, so the row holds them all', async () => {
    const p = draw(true);
    p.run(() =>
      p.sync.post({ id: '1', name: 'Test', url: 'https://decentraland.org', hidden: false }),
    );
    await p.tick();
    const Transform = components.UiTransform(p.engine);
    const Text = components.UiText(p.engine);
    const line = (value: string) =>
      [...p.engine.getEntitiesWith(Text)].find(([, text]) => text.value === value)!;
    for (const value of ['<b>Test</b>', 'decentraland.org']) {
      const [entity] = line(value);
      expect(Transform.get(entity).height).toBeGreaterThan(0);
    }
    expect(line('decentraland.org')[1].textWrap).toBe(1); // TW_NO_WRAP: each line is cut to fit
  });

  it('should not count the formatting tags that are removed from a name', async () => {
    const p = draw(true);
    await p.tick();
    p.type(0, '<b>Slido</b>');
    await p.tick();
    expect(p.texts()).toContain('5 / 24');
  });

  it('should refuse a name over its limit instead of counting past it', async () => {
    const p = draw(true);
    await p.tick();
    p.type(0, 'a'.repeat(30));
    p.type(1, 'https://slido.com');
    await p.tick();
    expect(p.texts()).toEqual(expect.arrayContaining(['30 / 24', 'Use 24 characters or fewer.']));
    p.type(0, 'a'.repeat(24));
    await p.tick();
    expect(p.texts()).toContain('24 / 24');
    expect(p.texts()).not.toContain('Use 24 characters or fewer.');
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
