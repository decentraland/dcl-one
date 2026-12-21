import { describe, expect, it, vi } from 'vitest';

import { createIdentityKeys } from './identity';
import { createScopedIdentity, readEvents, scenePath, scopedLoginMessage } from './sceneInsights';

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
  it("should add one scoped link to the session's chain, ending within 12 hours", async () => {
    const session = { ephemeralIdentity: createIdentityKeys(), authChain: [] };
    const now = Date.parse('2026-12-21T00:00:00.000Z');

    const scoped = await createScopedIdentity(session, now);

    expect(scoped.authChain).toHaveLength(1);
    expect(scoped.authChain[0].type).toBe('ECDSA_SCOPED_EPHEMERAL');
    expect(scoped.authChain[0].payload).toContain(
      `Ephemeral: ${scoped.ephemeralIdentity.address.toLowerCase()}`,
    );
    expect(scoped.expiration.getTime() - now).toBeLessThan(12 * 60 * 60 * 1000);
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
});
