import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IEngine } from '@dcl/ecs';
import type * as Toolkit from '../src/admin-toolkit-ui';
import type * as Moderation from '../src/admin-toolkit-ui/ModerationControl/utils';

const HOST = '0x00000000000000000000000000000000000000aa';
const GUEST = '0x00000000000000000000000000000000000000bb';
const LOST = { ok: false, body: '' };
const answer = (body: unknown) => ({ ok: true, body: JSON.stringify(body) });
const admins = (...addresses: string[]) =>
  answer(addresses.map(admin => ({ admin, name: admin, canBeRemoved: true })));

type Request = { url: string; init?: { method?: string } };
const host = vi.hoisted(() => ({
  signedFetch: vi.fn(),
  sent: [] as string[],
  handlers: new Map<string, (payload: unknown, sender: string) => void>(),
  isPreview: false,
}));

vi.mock('@dcl/sdk/message-bus', () => ({
  MessageBus: class {
    on = (type: string, handler: (payload: unknown, sender: string) => void) =>
      host.handlers.set(type, handler);
  },
}));
// One stub file stands for every `~system` module, so one mock holds all of them.
vi.mock('~system/SignedFetch', async original => ({
  ...(await original<object>()),
  signedFetch: host.signedFetch,
  getRealm: async () => ({
    realmInfo: { baseUrl: 'https://node.test', networkId: 1, isPreview: host.isPreview },
  }),
  getExplorerInformation: async () => ({ platform: 'desktop' }),
  send: async ({ message }: { message: string }) => {
    host.sent.push(JSON.parse(message).message);
    return {};
  },
}));

describe('when the admin toolkit reads its lists', () => {
  let engine: IEngine;
  let toolkit: typeof Toolkit;
  let moderation: typeof Moderation;
  let onAdmins: ReturnType<typeof vi.fn>;
  let onBans: ReturnType<typeof vi.fn>;

  const listed = () => toolkit.getSceneAdminsCache().map(({ address }) => address);
  const settle = () => new Promise(resolve => setTimeout(resolve, 0));
  const wait = async (seconds: number) => {
    await engine.update(seconds);
    await settle();
  };
  const start = () => toolkit.initializeAdminData(engine);

  beforeEach(async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    host.isPreview = false;
    host.sent.length = 0;
    host.handlers.clear();
    onAdmins = vi.fn(async () => admins(HOST));
    onBans = vi.fn();
    host.signedFetch.mockReset().mockImplementation(async ({ url, init }: Request) => {
      if (url.includes('/scene-admin')) return onAdmins(init?.method ?? 'GET');
      if (url.includes('/scene-bans')) return onBans(new URL(url).search);
      return answer({ screens: [] });
    });
    vi.resetModules();
    const { Engine } = await import('@dcl/ecs');
    const { createComponents } = await import('../src/definitions');
    const { setAdminConfig } = await import('../src/admin-toolkit-ui/config');
    toolkit = await import('../src/admin-toolkit-ui');
    moderation = await import('../src/admin-toolkit-ui/ModerationControl/utils');
    engine = Engine();
    createComponents(engine);
    setAdminConfig({ videoControl: { isEnabled: true } } as never, engine.addEntity());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('and the first read of the admins has no answer', () => {
    beforeEach(async () => {
      onAdmins.mockResolvedValueOnce(LOST);
      await start();
    });

    it('should read them again after 2 seconds', async () => {
      expect(listed()).toEqual([]);

      await wait(1);
      expect(onAdmins).toHaveBeenCalledTimes(1);
      await wait(1);

      expect(onAdmins).toHaveBeenCalledTimes(2);
      expect(listed()).toEqual([HOST]);
    });

    it('should follow the messages of an admin from then on', async () => {
      await wait(2);
      onAdmins.mockResolvedValueOnce(admins(HOST, GUEST));

      host.handlers.get('admin:sync-admins')!({}, HOST);
      await settle();

      expect(listed()).toEqual([HOST, GUEST]);
    });

    it('should not read them again after an answer', async () => {
      await wait(2);
      await wait(60);

      expect(onAdmins).toHaveBeenCalledTimes(2);
    });
  });

  describe('and no read of the admins has an answer', () => {
    beforeEach(async () => {
      onAdmins.mockResolvedValue(LOST);
      await start();
    });

    it('should stop after the waits used for the screens', async () => {
      for (const seconds of [2, 4, 8, 16]) await wait(seconds);
      await wait(600);

      expect(onAdmins).toHaveBeenCalledTimes(5);
    });
  });

  describe('and a later read of the admins fails', () => {
    beforeEach(async () => {
      await start();
    });

    it.each([
      ['with no answer', LOST],
      ['with a body that is not JSON', { ok: true, body: '<html>' }],
      ['with a body that is not a list', answer({})],
    ])('should keep the list it has %s', async (_, failed) => {
      onAdmins.mockResolvedValueOnce(failed);

      await toolkit.fetchSceneAdmins();

      expect(listed()).toEqual([HOST]);
    });
  });

  describe('and two reads of the admins answer out of order', () => {
    it('should keep what the last one asked was told', async () => {
      await start();
      let answerFirst = (_: unknown) => {};
      onAdmins
        .mockReturnValueOnce(new Promise(resolve => (answerFirst = resolve)))
        .mockResolvedValueOnce(admins(HOST, GUEST));

      const first = toolkit.fetchSceneAdmins();
      await toolkit.fetchSceneAdmins();
      answerFirst(admins(HOST));
      await first;

      expect(listed()).toEqual([HOST, GUEST]);
    });
  });

  describe('and the scene runs in a preview', () => {
    beforeEach(async () => {
      host.isPreview = true;
      await start();
    });

    it('should not ask again', async () => {
      vi.mocked(console.log).mockClear();

      await wait(2);

      expect(console.log).not.toHaveBeenCalled();
    });
  });

  describe('and adding an admin is refused', () => {
    const setError = vi.fn();
    const add = () =>
      moderation.handleAddAdmin({ admin: GUEST }, setError, () => undefined, vi.fn());

    beforeEach(async () => {
      setError.mockReset();
      await start();
      host.sent.length = 0;
      onAdmins.mockResolvedValueOnce(LOST);
    });

    it('should show the person when the list has them, and tell the others', async () => {
      onAdmins.mockResolvedValue(admins(HOST, GUEST));

      await add();

      expect(listed()).toEqual([HOST, GUEST]);
      expect(setError).toHaveBeenCalledWith(
        'Please try again with a valid NAME or wallet address.',
      );
      expect(host.sent).toEqual(['admin:sync-admins']);
    });

    it('should tell them after a later read when the first has no answer either', async () => {
      onAdmins.mockResolvedValueOnce(LOST).mockResolvedValue(admins(HOST, GUEST));

      await add();
      expect(host.sent).toEqual([]);
      await wait(2);

      expect(listed()).toEqual([HOST, GUEST]);
      expect(host.sent).toContain('admin:sync-admins');
    });

    it('should tell them when another admin was removed meanwhile', async () => {
      onAdmins.mockResolvedValue(admins(GUEST));

      await add();

      expect(host.sent).toEqual(['admin:sync-admins']);
    });

    it('should not tell the others when the list is the same', async () => {
      await add();

      expect(listed()).toEqual([HOST]);
      expect(host.sent).toEqual([]);
    });
  });

  describe('and the scene has more bans than one answer holds', () => {
    const PAGE = 100;
    const bans = Array.from({ length: 250 }, (_, i) => ({ bannedAddress: `0x${i}`, name: '' }));
    const page = (offset: number, total = bans.length) =>
      answer({ results: bans.slice(offset, offset + PAGE), total, page: 1, pages: 3, limit: PAGE });
    const offsetOf = (search: string) => Number(new URLSearchParams(search).get('offset') ?? 0);

    it('should read every page', async () => {
      onBans.mockImplementation(async (search: string) => page(offsetOf(search)));

      await toolkit.fetchSceneBans();

      expect(toolkit.getSceneBansCache()).toEqual(bans);
      expect(onBans.mock.calls).toEqual([[''], ['?offset=100'], ['?offset=200']]);
    });

    it('should stop when the server sends the same page again', async () => {
      onBans.mockImplementation(async () => page(0));

      await toolkit.fetchSceneBans();

      expect(toolkit.getSceneBansCache()).toEqual(bans.slice(0, PAGE));
      expect(onBans).toHaveBeenCalledTimes(2);
    });

    it('should show a ban once when the pages move while it reads them', async () => {
      onBans
        .mockResolvedValueOnce(page(0))
        .mockResolvedValueOnce(page(99, bans.length + 1))
        .mockResolvedValueOnce(page(199, bans.length + 1));

      await toolkit.fetchSceneBans();

      expect(toolkit.getSceneBansCache()).toEqual(bans);
    });

    it('should keep the pages it has when the next one fails', async () => {
      onBans.mockResolvedValueOnce(page(0)).mockResolvedValue(LOST);

      await toolkit.fetchSceneBans();

      expect(toolkit.getSceneBansCache()).toEqual(bans.slice(0, PAGE));
      expect(toolkit.getSceneBansTotal()).toBe(bans.length);
    });
  });

  describe('and the bans were read before', () => {
    const [first, second] = [HOST, GUEST].map(bannedAddress => ({ bannedAddress, name: '' }));

    beforeEach(async () => {
      onBans.mockResolvedValueOnce(answer({ results: [first, second], total: 2 }));
      await toolkit.fetchSceneBans();
      onBans.mockResolvedValue(LOST);
    });

    it('should keep them when a later read fails', async () => {
      await toolkit.fetchSceneBans();

      expect(toolkit.getSceneBansCache()).toEqual([first, second]);
      expect(toolkit.getSceneBansTotal()).toBe(2);
    });

    it('should take off only the person who was unbanned when the read after it fails', async () => {
      onBans.mockResolvedValueOnce(answer({}));

      expect(await moderation.handleUnbanUser(HOST)).toBe(true);

      expect(toolkit.getSceneBansCache()).toEqual([second]);
      expect(toolkit.getSceneBansTotal()).toBe(1);
    });
  });

  describe('and the bans fit in one answer', () => {
    it('should ask once', async () => {
      onBans.mockResolvedValue(answer({ results: [], total: 0, page: 1, pages: 0, limit: 100 }));

      await toolkit.fetchSceneBans();

      expect(onBans).toHaveBeenCalledTimes(1);
    });
  });
});
