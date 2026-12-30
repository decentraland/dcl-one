import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InMemoryTransport, RPC } from '@dcl/mini-rpc';

import { SceneRpcClient, SceneRpcTimeoutError, SceneRpcUnsupportedError } from './client';

describe('SceneRpcClient errors', () => {
  let client: SceneRpcClient;
  let inspector: RPC<string, any, any>;

  beforeEach(() => {
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    client = new SceneRpcClient(host);
    inspector = new RPC('SceneRpcInbound', iframe);
  });

  describe('when the inspector has no handler for the method', () => {
    it('should reject with SceneRpcUnsupportedError naming it', async () => {
      const error = await client.saveScene().catch((e: unknown) => e);

      expect(error).toBeInstanceOf(SceneRpcUnsupportedError);
      expect((error as SceneRpcUnsupportedError).method).toBe('save_scene');
    });
  });

  describe('when the inspector answers with its own error', () => {
    beforeEach(() => {
      inspector.handle('save_scene', async () => {
        throw new Error('EBUSY: resource busy or locked');
      });
    });

    it('should pass that error through untyped', async () => {
      const error = await client.saveScene().catch((e: unknown) => e);

      expect(error).not.toBeInstanceOf(SceneRpcUnsupportedError);
      expect(error).not.toBeInstanceOf(SceneRpcTimeoutError);
      expect((error as Error).message).toBe('EBUSY: resource busy or locked');
    });
  });

  describe('when the inspector never answers', () => {
    beforeEach(() => {
      vi.useFakeTimers();
      inspector.handle('get_scene_settings', () => new Promise(() => undefined));
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('should reject with SceneRpcTimeoutError after the request timeout', async () => {
      const settled = client.getSceneSettings().catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(5000);

      const error = await settled;
      expect(error).toBeInstanceOf(SceneRpcTimeoutError);
      expect((error as SceneRpcTimeoutError).method).toBe('get_scene_settings');
    });
  });
});

describe('SceneRpcClient settleLevel', () => {
  let client: SceneRpcClient;
  let inspector: RPC<string, any, any>;

  beforeEach(() => {
    vi.useFakeTimers();
    const host = new InMemoryTransport();
    const iframe = new InMemoryTransport();
    host.connect(iframe);
    iframe.connect(host);
    client = new SceneRpcClient(host);
    inspector = new RPC('SceneRpcInbound', iframe);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('should go on when no inspector answers', async () => {
    inspector.handle('has_unsaved_level', () => new Promise(() => undefined));
    const settled = client.settleLevel();
    await vi.advanceTimersByTimeAsync(5000);
    expect(await settled).toBe(true);
  });

  it('should know whether the viewport shows a level', async () => {
    inspector.handle('is_level_shown', async () => true);
    expect(await client.isLevelShown()).toBe(true);
  });

  it('should ask nothing while everything is saved', async () => {
    const ask = vi.fn(async () => false);
    inspector.handle('has_unsaved_level', async () => false);
    inspector.handle('ask_to_save_level', ask);
    expect(await client.settleLevel()).toBe(true);
    expect(ask).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'should wait for the creator for as long as it takes: %s',
    async answer => {
      inspector.handle('has_unsaved_level', async () => true);
      inspector.handle(
        'ask_to_save_level',
        () => new Promise(resolve => setTimeout(() => resolve(answer), 10 * 60_000)),
      );
      const settled = client.settleLevel();
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(await settled).toBe(answer);
    },
  );
});
