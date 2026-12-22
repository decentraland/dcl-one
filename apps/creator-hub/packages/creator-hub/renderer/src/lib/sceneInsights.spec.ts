import { describe, expect, it, vi } from 'vitest';

import { createIdentityKeys } from './identity';
import {
  MAX_COUNTED_ERRORS,
  countErrorsSince,
  createScopedIdentity,
  readEvents,
  scenePath,
  scopedLoginMessage,
  tailErrorReason,
} from './sceneInsights';

vi.mock('/@/config', () => ({ config: { get: () => '' } }));
vi.mock('./auth', () => ({ AuthServerProvider: { getAccount: () => undefined } }));
vi.mock('@dcl/single-sign-on-client', () => ({ localStorageGetIdentity: () => null }));

const streamOf = (...chunks: string[]) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  });

describe('scopedLoginMessage', () => {
  it('should grant the three insights reads and nothing else, until the expiration', () => {
    expect(scopedLoginMessage('0xABC', new Date('2026-12-21T12:00:00.000Z'))).toBe(
      [
        'Decentraland Scoped Login',
        'Ephemeral: 0xabc',
        'Expiration: 2026-12-21T12:00:00.000Z',
        'Allow: insights:logs-read',
        'Allow: insights:executions-read',
        'Allow: insights:metrics-read',
      ].join('\n'),
    );
  });
});

describe('createScopedIdentity', () => {
  const now = Date.parse('2026-12-21T00:00:00.000Z');
  const HOUR = 60 * 60 * 1000;
  const sessionEnding = (end: number) => ({
    ephemeralIdentity: createIdentityKeys(),
    authChain: [],
    expiration: new Date(end),
  });

  describe('when the session lasts longer than the scoped login', () => {
    it("should add one scoped link to the session's chain, ending 11 hours from now", async () => {
      const scoped = await createScopedIdentity(sessionEnding(now + 30 * 24 * HOUR), now);

      expect(scoped.authChain).toHaveLength(1);
      expect(scoped.authChain[0].type).toBe('ECDSA_SCOPED_EPHEMERAL');
      expect(scoped.authChain[0].payload).toContain(
        `Ephemeral: ${scoped.ephemeralIdentity.address.toLowerCase()}`,
      );
      expect(scoped.expiration.getTime()).toBe(now + 11 * HOUR);
    });
  });

  describe('when the session ends sooner than 11 hours from now', () => {
    it('should end the scoped login when the session ends', async () => {
      const scoped = await createScopedIdentity(sessionEnding(now + 2 * HOUR), now);

      expect(scoped.expiration.getTime()).toBe(now + 2 * HOUR);
      expect(scoped.authChain[0].payload).toContain(
        `Expiration: ${new Date(now + 2 * HOUR).toISOString()}`,
      );
    });
  });

  describe('when the session ends within the next few minutes', () => {
    it('should refuse and ask to sign in again', async () => {
      await expect(createScopedIdentity(sessionEnding(now + 60 * 1000), now)).rejects.toMatchObject(
        { status: 401, message: 'Sign in again to read server logs.' },
      );
    });
  });
});

describe('scenePath', () => {
  it('should address a world scene by its world and a Genesis City scene by main', () => {
    expect(scenePath({ world: 'plaza.dcl.eth', base: { x: 0, y: 0 } })).toBe(
      '/v1/realms/plaza.dcl.eth/scenes/0%2C0',
    );
    expect(scenePath({ world: null, base: { x: -1, y: 2 } })).toBe('/v1/realms/main/scenes/-1%2C2');
  });
});

describe('readEvents', () => {
  it('should hand over each event, even when it arrives split across chunks', async () => {
    const events: [string, string][] = [];

    await readEvents(
      streamOf('event: log\ndata: {"msg":', '"hello"}\n\n: keep-alive\n\ndata: plain\r\n\r\n'),
      (event, data) => events.push([event, data]),
    );

    expect(events).toEqual([
      ['log', '{"msg":"hello"}'],
      ['message', 'plain'],
    ]);
  });

  it('should stop reading and pass on what the handler throws', async () => {
    const events: string[] = [];
    const read = readEvents(
      streamOf('event: error\ndata: {"error":"tail closed"}\n\nevent: log\ndata: {}\n\n'),
      event => {
        events.push(event);
        if (event === 'error') throw new Error('tail closed');
      },
    );

    await expect(read).rejects.toThrow('tail closed');
    expect(events).toEqual(['error']);
  });
});

describe('tailErrorReason', () => {
  it("should read the server's reason from the error event", () => {
    expect(tailErrorReason('{"error":"Too many open tails"}')).toBe('Too many open tails');
  });

  it('should use the text itself when it is not the JSON shape', () => {
    expect(tailErrorReason('gone')).toBe('gone');
    expect(tailErrorReason('')).toBe('');
  });
});

describe('countErrorsSince', () => {
  const PLACE = { world: 'plaza.dcl.eth', base: { x: 0, y: 0 } };
  const errors = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: String(i),
      timestamp: '2026-12-22T10:00:00Z',
      level: 'error' as const,
      message: 'boom',
    }));

  it('should page through the error lines since the given time', async () => {
    const read = vi
      .fn()
      .mockResolvedValueOnce({ logs: errors(1000), nextCursor: 'next' })
      .mockResolvedValueOnce({ logs: errors(250), nextCursor: null });
    const since = new Date('2026-12-22T00:00:00Z');

    expect(await countErrorsSince(PLACE, since, undefined, read)).toEqual({
      count: 1250,
      capped: false,
    });
    expect(read.mock.calls.map(([, query]) => query)).toEqual([
      { level: 'error', from: '2026-12-22T00:00:00.000Z', cursor: undefined, limit: 1000 },
      { level: 'error', from: '2026-12-22T00:00:00.000Z', cursor: 'next', limit: 1000 },
    ]);
  });

  it('should stop at the cap and say there are more', async () => {
    const read = vi.fn().mockResolvedValue({ logs: errors(1000), nextCursor: 'next' });

    expect(await countErrorsSince(PLACE, new Date(), undefined, read)).toEqual({
      count: MAX_COUNTED_ERRORS,
      capped: true,
    });
    expect(read).toHaveBeenCalledTimes(MAX_COUNTED_ERRORS / 1000);
  });
});
