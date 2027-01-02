import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as Gatekeeper from '../packs/smart_items/assets/admin_toolkit/gatekeeper';
import type * as Moderation from '../packs/smart_items/assets/admin_toolkit/moderation';

// Where the item asks for the scene's admins and bans, and what it does with the answers.

const mocks = vi.hoisted(() => ({
  realm: {} as object,
  signedFetch: vi.fn(),
  reportAdminsEdited: vi.fn(),
}));

// The tests' `~system/*` modules are one stub file, so this mock is all of them.
vi.mock('~system/SignedFetch', async original => ({
  ...(await original<object>()),
  getRealm: async () => ({ realmInfo: mocks.realm }),
  signedFetch: mocks.signedFetch,
}));
vi.mock('../packs/smart_items/assets/admin_toolkit/client', () => ({
  reportAdminsEdited: mocks.reportAdminsEdited,
}));

const ADMIN = `0x${'a'.repeat(40)}`;
const VISITOR = `0x${'b'.repeat(40)}`;
const answer = (body: unknown) => ({ ok: true, status: 200, body: JSON.stringify(body) });
const listed = (...addresses: string[]) =>
  answer(addresses.map(admin => ({ name: 'Someone', admin, canBeRemoved: true })));
const requests = () =>
  mocks.signedFetch.mock.calls.map(([{ url, init }]) => [
    init?.method ?? 'GET',
    new URL(url).pathname,
    init?.body && JSON.parse(init.body),
  ]);

let gatekeeper: typeof Gatekeeper;
let moderation: typeof Moderation;

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  mocks.realm = { baseUrl: 'https://peer.decentraland.org', networkId: 1, isPreview: false };
  mocks.signedFetch.mockResolvedValue(listed(ADMIN));
  gatekeeper = await import('../packs/smart_items/assets/admin_toolkit/gatekeeper');
  moderation = await import('../packs/smart_items/assets/admin_toolkit/moderation');
});

describe("the gatekeeper's address", () => {
  it.each([
    ['https://peer.decentraland.org', 1, 'https://comms-gatekeeper.decentraland.org'],
    [
      'https://peer.decentraland.zone/content',
      11155111,
      'https://comms-gatekeeper.decentraland.zone',
    ],
    ['https://node.example.com/world/show', 1, 'https://node.example.com/comms-gatekeeper'],
    ['http://node.example.com:8080', 1, 'http://node.example.com:8080/comms-gatekeeper'],
    // Not one of Decentraland's hosts, whatever it is called.
    [
      'https://decentraland.org.example.com',
      1,
      'https://decentraland.org.example.com/comms-gatekeeper',
    ],
  ])('should be, on the realm %s, %s: %s', async (baseUrl, networkId, address) => {
    mocks.realm = { baseUrl, networkId, isPreview: false };
    await gatekeeper.getSceneAdmins();
    expect(mocks.signedFetch.mock.calls[0][0].url).toBe(`${address}/scene-admin`);
  });
});

describe('when two reads of the admin list are under way', () => {
  const REFUSED = { ok: false, status: 503, body: 'unavailable' };
  let answers: ((response: object) => void)[];
  let older: Promise<boolean>;
  let newer: Promise<boolean>;

  beforeEach(async () => {
    answers = [];
    mocks.signedFetch.mockImplementation(() => new Promise(resolve => answers.push(resolve)));
    older = moderation.refreshAdmins();
    newer = moderation.refreshAdmins();
    await vi.waitFor(() => expect(answers).toHaveLength(2));
  });

  it('should keep the list of the older one when the newer one fails', async () => {
    answers[1](REFUSED);
    expect(await newer).toBe(false);
    answers[0](listed(ADMIN));
    expect(await older).toBe(true);
    expect(moderation.isAdmin(ADMIN)).toBe(true);
  });

  it.each([
    ['a list', listed(VISITOR)],
    ['a failure', REFUSED],
  ])(
    'should keep the list of the newer one when the older one ends later with %s',
    async (_, late) => {
      answers[1](listed(ADMIN));
      expect(await newer).toBe(true);
      answers[0](late);
      expect(await older).toBe(true);
      expect(moderation.sceneAdmins().map(({ address }) => address)).toEqual([ADMIN]);
    },
  );
});

describe('who the panel shows for', () => {
  it('should be an admin of the scene, and nobody else', async () => {
    expect(moderation.isAdmin(ADMIN)).toBe(false);
    expect(await moderation.refreshAdmins()).toBe(true);
    expect(moderation.isAdmin(ADMIN.toUpperCase().replace('0X', '0x'))).toBe(true);
    expect(moderation.isAdmin(VISITOR)).toBe(false);
    expect(moderation.isAdmin(undefined)).toBe(false);
  });

  it('should keep the last list after a read that failed', async () => {
    await moderation.refreshAdmins();
    mocks.signedFetch.mockResolvedValue({ ok: false, status: 503, body: 'unavailable' });
    expect(await moderation.refreshAdmins()).toBe(false);
    expect(moderation.isAdmin(ADMIN)).toBe(true);
  });

  it('should follow the newest read when an older one answers last', async () => {
    let answerFirst = (_: unknown) => {};
    mocks.signedFetch.mockReturnValueOnce(new Promise(resolve => (answerFirst = resolve)));
    const first = moderation.refreshAdmins();
    await vi.waitFor(() => expect(mocks.signedFetch).toHaveBeenCalledTimes(1));
    mocks.signedFetch.mockResolvedValue(listed(VISITOR));
    await moderation.refreshAdmins();
    answerFirst(listed(ADMIN));
    await first;
    expect(moderation.isAdmin(VISITOR)).toBe(true);
    expect(moderation.isAdmin(ADMIN)).toBe(false);
  });
});

describe('when an admin removes someone from a list', () => {
  it('should remove the admin, then have everyone read the list again', async () => {
    expect(await moderation.removeAdmin(ADMIN)).toBeUndefined();
    await vi.waitFor(() => expect(requests()).toHaveLength(2));
    expect(requests()).toEqual([
      ['DELETE', '/scene-admin', { admin: ADMIN }],
      ['GET', '/scene-admin', undefined],
    ]);
    expect(mocks.reportAdminsEdited).toHaveBeenCalledOnce();
  });

  it('should say why the gatekeeper did not remove the admin', async () => {
    const body = JSON.stringify({ error: 'You cannot remove this admin' });
    mocks.signedFetch.mockResolvedValue({ ok: false, status: 400, body });
    expect(await moderation.removeAdmin(ADMIN)).toBe('You cannot remove this admin');
    expect(mocks.reportAdminsEdited).not.toHaveBeenCalled();
  });

  it('should lift a ban, then read the bans again', async () => {
    mocks.signedFetch
      .mockResolvedValueOnce(answer({}))
      .mockResolvedValueOnce(answer({ results: [] }));
    expect(await moderation.unbanUser(VISITOR)).toBe(true);
    await vi.waitFor(() => expect(requests()).toHaveLength(2));
    expect(requests()).toEqual([
      ['DELETE', '/scene-bans', { banned_address: VISITOR }],
      ['GET', '/scene-bans', undefined],
    ]);
  });

  describe('and the lists can not be read after that', () => {
    const BANS = answer({ results: [ADMIN, VISITOR].map(bannedAddress => ({ bannedAddress })) });
    const never = () => new Promise(() => {});
    const REFUSED = { ok: false, status: 503, body: 'unavailable' };

    it.each([
      ['never answers', never],
      ['fails', async () => REFUSED],
    ])('should be done, and not list them, when the read %s', async (_, read) => {
      mocks.signedFetch.mockResolvedValueOnce(listed(ADMIN, VISITOR)).mockResolvedValueOnce(BANS);
      await moderation.refreshAdmins();
      await moderation.refreshBans();
      mocks.signedFetch.mockImplementation(({ init }) => (init ? answer({}) : read()));
      expect(await moderation.removeAdmin(VISITOR)).toBeUndefined();
      expect(await moderation.unbanUser(ADMIN)).toBe(true);
      expect((await moderation.addAdmin([], { address: VISITOR })).ok).toBe(true);
      expect((await moderation.banUser([], { address: VISITOR })).ok).toBe(true);
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(moderation.sceneAdmins().map(({ address }) => address)).toEqual([ADMIN]);
      expect(moderation.bannedUsers().map(ban => ban.bannedAddress)).toEqual([VISITOR]);
    });

    it('should follow the newest read of the bans when an older one answers last', async () => {
      let answerFirst = (_: unknown) => {};
      mocks.signedFetch.mockReturnValueOnce(new Promise(resolve => (answerFirst = resolve)));
      const first = moderation.refreshBans();
      await vi.waitFor(() => expect(mocks.signedFetch).toHaveBeenCalledTimes(1));
      mocks.signedFetch.mockResolvedValue(answer({ results: [] }));
      await moderation.refreshBans();
      answerFirst(BANS);
      await first;
      expect(moderation.bannedUsers()).toEqual([]);
    });
  });

  it('should say that a ban was not lifted', async () => {
    mocks.signedFetch.mockResolvedValue({ ok: false, status: 503, body: 'unavailable' });
    expect(await moderation.unbanUser(VISITOR)).toBe(false);
  });
});
