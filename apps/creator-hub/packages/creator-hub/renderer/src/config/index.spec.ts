import { beforeEach, describe, expect, it, vi } from 'vitest';

import { env } from '#preload';

import dclOne from './env/dcl-one.json';
import dcl2 from './env/dcl2.json';
import dev from './env/dev.json';

const loadConfig = async (appEnv: string) => {
  vi.mocked(env.getEnv).mockReturnValue(appEnv as never);
  return (await import('./index')).config;
};

describe('config', () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it.each([
    ['dcl-one', dclOne],
    ['dcl2', dcl2],
    ['dev', dev],
  ])('should load the %s environment', async (appEnv, expected) => {
    const config = await loadConfig(appEnv);

    expect(config.get('PEER_URL')).toBe(expected.PEER_URL);
    expect(config.get('CHAIN_ID')).toBe(expected.CHAIN_ID);
  });

  it('should define every key of dev in dcl2, on the same chain', () => {
    expect(Object.keys(dcl2)).toEqual(Object.keys(dev));
    expect(dcl2.CHAIN_ID).toBe(dev.CHAIN_ID);
    expect(dcl2.LAND_REGISTRY_ADDRESS).toBe(dev.LAND_REGISTRY_ADDRESS);
  });
});
