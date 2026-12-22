import { existsSync } from 'fs';
import { resolve } from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Entity } from '@dcl/ecs';
import { fakeSdkEcs, loadScriptEngine, triggers, type ScriptEngine } from './script-harness';

const player = vi.hoisted(() => ({ wearables: [] as string[] }));

vi.mock('@dcl/sdk/ecs', () => fakeSdkEcs());
vi.mock('@dcl/sdk/math', () => import('@dcl/ecs-math'));
vi.mock('@dcl/sdk/src/players', () => ({ getPlayer: () => player }));

const ITEM = resolve(__dirname, '../packs/smart_items/assets/wearable_scanner');
const WEARABLE = 'urn:decentraland:off-chain:base-avatars:thug_life';
const SCAN_SECONDS = 4;

describe('Wearable Scanner', () => {
  let ecs: ScriptEngine;
  let scanner: Entity;
  let onAccessGranted: ReturnType<typeof vi.fn>;

  const playing = () => ecs.AudioSource.get(scanner).audioClipUrl;

  beforeEach(async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    ecs = await loadScriptEngine();
    const { WearableScanner } = await import(
      '../packs/smart_items/assets/wearable_scanner/WearableScanner'
    );
    scanner = ecs.engine.addEntity();
    const thumbnail = ecs.engine.addEntity();
    ecs.Transform.create(thumbnail, { parent: scanner });
    ecs.Name.create(thumbnail, { value: 'Wearable-thumbnail' });
    onAccessGranted = vi.fn();
    await new WearableScanner(ITEM, scanner, WEARABLE, onAccessGranted).start();
    triggers.enter[0]({});
  });

  it('should play a sound the item ships while it scans', () => {
    expect(playing()).toBe(`${ITEM}/LaserHum.mp3`);
    expect(existsSync(playing())).toBe(true);
  });

  it.each([
    { result: 'granted', wearables: [WEARABLE], sound: 'accept.mp3', calls: 1 },
    { result: 'denied', wearables: [], sound: 'access_denied.mp3', calls: 0 },
  ])('should play a sound the item ships when access is $result', async scan => {
    player.wearables = scan.wearables;
    await ecs.engine.update(SCAN_SECONDS);

    expect(playing()).toBe(`${ITEM}/${scan.sound}`);
    expect(existsSync(playing())).toBe(true);
    expect(onAccessGranted).toHaveBeenCalledTimes(scan.calls);
  });
});
